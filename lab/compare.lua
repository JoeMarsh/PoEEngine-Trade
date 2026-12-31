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

-- Simulate one extra modifier at a time on a copy of the active item. Using
-- the actual slot matters for local defences, weapon damage and gem levels.
local function probeSlot(q)
    local tab = build.itemsTab
    local slot = tab.slots[q.slot]
    local equipped = slot and tab.items[slot.selItemId]
    local ws = build.calcsTab.mainEnv.weaponSet or tab.activeItemSet.weaponSet
    if not equipped or slot.inactive or (slot.weaponSet and slot.weaponSet ~= ws) then
        return {error="Select the active weapon set in your build first"}
    end
    local raw = equipped:BuildRaw()
    local function measure(line)
        local copy = new("Item"):Item(raw .. "\n" .. line)
        -- Unique modifiers may be reordered during parsing.
        if line ~= "" then
            local parsed = false
            for _, mod in ipairs(copy.explicitModLines) do
                if mod.line == line and not mod.extra then parsed = true break end
            end
            if not parsed then return nil end
        end
        return stats(calc({repSlotName=q.slot, repItem=copy}))
    end
    local control = measure("")
    local results = {}
    for i, line in ipairs(q.probes) do
        if i > 40 then break end
        local ok, output = pcall(measure, line)
        if ok and output then results[tostring(i)] = output end
    end
    -- Test what an unequip would cost, including lost resistance at cap.
    -- Removing a skill-granting item can invalidate the main calculation.
    local ok, empty = pcall(function() return stats(calc({repSlotName=q.slot})) end)
    return {base=control, probes=results, empty=ok and empty or nil}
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
    if q.probes then return probeSlot(q) end
    if not q.item then return {base=base} end
    if #q.item > 32768 or not q.item:find("Rarity: ") or q.item:lower():find("unidentified") then
        return {error="Incomplete item"}
    end
    local raw = q.item:gsub("\r",""):gsub("^Item Class: [^\n]+\n", "")
    raw = raw:gsub("\nBlock Chance: ", "\nChance to Block: ")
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
