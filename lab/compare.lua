-- Same item overrides as Preview's Items tab. Do not edit the equipped set.
arg = {}
io.read = function() return "" end
print = function() end
local json = require("dkjson")
dofile("HeadlessWrapper.lua")
assert(build and not __mainObject__.promptMsg, __mainObject__.promptMsg)
main.disableDevAutoSave = true
-- Desktop Preview reserves more space between collections than a background helper needs.
if _VERSION == "Lua 5.1" then collectgarbage("setpause", 130) end

local ready, calc, base
local function stats(output)
    local result = {}
    for _, key in ipairs({
        "FullDPS", "CombinedDPS", "TotalEHP", "Life", "EnergyShield", "Armour", "Evasion",
        "Str", "Dex", "Int", "ReqStr", "ReqDex", "ReqInt", "Spirit", "SpiritUnreserved",
        "FireResist", "ColdResist", "LightningResist", "ChaosResist", "FireResistMax",
        "ColdResistMax", "LightningResistMax", "ChaosResistMax", "FireResistOverCap",
        "ColdResistOverCap", "LightningResistOverCap", "ChaosResistOverCap",
        "Mana", "ManaCost", "ManaCostPerSecond", "Speed", "EffectiveMovementSpeedMod",
        "LifeRegenRecovery", "ManaRegenRecovery", "EnergyShieldRecharge",
        "EvadeChance", "DeflectChance", "EffectiveBlockChance", "EffectiveSpellBlockChance",
        "PhysicalMaximumHitTaken", "FireMaximumHitTaken", "ColdMaximumHitTaken",
        "LightningMaximumHitTaken", "ChaosMaximumHitTaken", "sharedMindOverMatter",
        "CritChance", "CritMultiplier", "HitChance"
    }) do
        local n = output[key]
        if type(n) == "number" and n == n and math.abs(n) < math.huge then result[key] = n end
    end
    return result
end

local function compare(q)
    if q.xml then
        ready = false
        if #q.xml > 4000000 or not (q.xml:find("<PathOfBuilding2>") and q.xml:find("</PathOfBuilding2>") and q.xml:find("<Build ") and
                q.xml:find('<Spec [^>]-treeVersion="1_0"') and q.xml:find("<Skill ") and q.xml:find("<ItemSet ")) then
            return {error="Need a complete 1.0 export"}
        end
        local previous = build.calcsTab
        wipeGlobalCache()
        loadBuildFromXML(q.xml, "Local comparison")
        assert(not __mainObject__.promptMsg and build.calcsTab ~= previous
            and build.spec.treeVersion == "1_0", "Build not loaded")
        build.itemsTab:UpdateSockets()
        calc, base = build.calcsTab:GetMiscCalculator()
        base = stats(base)
        previous = nil
        collectgarbage("collect")
        assert(base.Life and (base.FullDPS or base.CombinedDPS), "Incomplete build")
        ready = true
    end
    assert(ready, "No build")
    if not q.item then return {base=base} end
    if #q.item > 32768 or not q.item:find("Rarity: ") or q.item:lower():find("unidentified") then
        return {error="Incomplete item"}
    end
    local raw = q.item:gsub("\r",""):gsub("^Item Class: [^\n]+\n", "")
    local item = new("Item"):Item(raw)
    if not item.base then return {error="Unknown base"} end
    if item.rarity ~= "UNIQUE" and item.rarity ~= "RARE" and item.rarity ~= "MAGIC" then
        return {error="Unsupported rarity"}
    end
    local lines = 0
    for _, group in ipairs({"explicitModLines","implicitModLines","enchantModLines","runeModLines","buffModLines"}) do
        for _, line in ipairs(item[group] or {}) do
            if line.extra then return {error="Unparsed modifier"} end
            lines = lines + 1
        end
    end
    if lines == 0 then return {error="No parsed modifiers"} end
    local tab = build.itemsTab
    local ws = build.calcsTab.mainEnv.weaponSet or tab.activeItemSet.weaponSet
    local slots = {}
    for name, slot in pairs(tab.slots) do
        if (not q.slot or name == q.slot) and not slot.nodeId and not slot.inactive
            and tab:IsItemValidForSlot(item, name) and (not slot.weaponSet or slot.weaponSet == ws)
            and (slot.weaponSet or slot.shown()) and not name:match("Flask") and not name:match("Charm") then
            slots[#slots+1] = name
        end
    end
    table.sort(slots)
    if #slots == 0 then return {error="No compatible active slot"} end
    local changes = {}
    for _, name in ipairs(slots) do
        local override = {repSlotName=name, repItem=item}
        local out
        if q.reference then
            -- Independent calculator construction, with no fast options or reused closure.
            local fresh = build.calcsTab.calcs.getMiscCalculator(build)
            out = stats(fresh(override, true))
        else
            out = stats(calc(override))
        end
        changes[#changes+1] = {slot=name, after=out}
    end
    return {base=base, changes=changes}
end

function compareJson(request)
    local ok, result = pcall(compare, json.decode(request))
    if not ok then
        ready = false
        return json.encode({error="Preview calculation failed", reset=true, detail=tostring(result)})
    end
    return json.encode(result)
end
