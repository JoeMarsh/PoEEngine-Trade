"""Build-time changes limited to the reviewed Preview version and Wasmoon 1.16.

Keep both calculator passes, all item overrides, parsing, and EHP enabled. Changes
to data consumers or the VM need a fresh parity run before moving the pins.
"""
import json
import re
import subprocess
from pathlib import Path


def replace(text, old, new, count=1):
    if text.count(old) != count:
        raise ValueError(f"Unexpected Preview source near {old!r}")
    return text.replace(old, new)


def flags(text):
    # This VM has 64-bit Lua integers. Preview splits masks into two words,
    # truncates high to 21 bits and sign-extends the low word. Bit 31 must
    # subtract 2^32 even for negative masks, including MatchAllMask.
    for name, op in (("and", "&"), ("or", "|"), ("xor", "~")):
        pattern = rf"local function {name}2\(a, b\).*?\nend"
        text, changes = re.subn(pattern, f"""local function {name}2(a, b)
    local bits = a {op} b
    return (bits & 0x1fffffffffffff) - ((bits & 0x80000000) << 1)
end""", text, flags=re.S)
        if changes != 1:
            raise ValueError(f"Unexpected {name}2 definition")
    return text


def check_flags(original, optimized):
    # Execute both definitions in the release VM. Include every single bit,
    # adjacent boundaries and negative masks (notably the signed low word).
    def definitions(text):
        return "\n".join(re.findall(r"local function (?:or|and|xor)2\(a, b\).*?\nend", text, re.S))

    return """
local HIGH_MASK_53, m_floor = 0x1fffff, math.floor
local bit_band, bit_bor, bit_bxor = bit.band, bit.bor, bit.bxor
""" + definitions(original) + """
local oldAnd, oldOr, oldXor = and2, or2, xor2
""" + definitions(optimized) + """
local masks = {0, -1, 0x1fffffffffffff, -0x80000000, 0x15555555555555}
for i=0,52 do
    local n = 1 << i
    masks[#masks+1], masks[#masks+2], masks[#masks+3] = n, n-1, -n
end
for _,a in ipairs(masks) do
    for _,b in ipairs(masks) do
        assert(oldAnd(a,b)==and2(a,b) and oldOr(a,b)==or2(a,b)
               and oldXor(a,b)==xor2(a,b), "Preview mask mismatch")
    end
end
"""


def optimize(files, lab):
    # Extract the exact level seen by GetUniqueDBItem, including renamed and
    # runeforged variants, from the unmodified desktop item loader. The other
    # consumer is the JSON import tab and reads the same requirement. No
    # desktop catalogue is needed to parse a real XML or clipboard item.
    path = lab.parent.parent / "unique-levels.json"
    checks = path.with_suffix(".lua")
    original = files["Data/Global.lua"]
    optimized = flags(original)
    checks.write_text(check_flags(original, optimized), encoding="utf-8")
    subprocess.run(["node", Path(__file__).with_name("index-uniques.mjs"),
                    lab, path, checks], check=True)
    checks.unlink()
    levels = json.loads(path.read_text(encoding="utf-8"))
    path.unlink()
    files["TradeLevels.lua"] = "return {\n" + "".join(
        f"[{json.dumps(name, ensure_ascii=False)}]={level},\n"
        for name, level in sorted(levels.items())) + "}\n"

    main = files["Modules/Main.lua"]
    start = main.index("\tif not self.saveNewModCache then\n\t\tlocal itemsCoroutine")
    end = main.index("\nend\n", start)
    if "self.mainBarHeight = 58" not in main:
        raise ValueError("Check first frame initialization")
    files["Modules/Main.lua"] = main[:start] + """    self.tradeLevels = {}
    for name, level in pairs(LoadModule("TradeLevels")) do
        self.tradeLevels[name] = {requirements = {naturalLevel = level}}
    end
    self.uniqueDB.loading = nil
    self.rareDB.loading = nil
""" + main[end:]
    files["Classes/Item.lua"] = replace(files["Classes/Item.lua"],
                                         "main.uniqueDB.list[", "main.tradeLevels[", 2)
    files["HeadlessWrapper.lua"] = replace(files["HeadlessWrapper.lua"],
        'runCallback("OnFrame") -- Need at least one frame for everything to initialise',
        'main.mainBarHeight = 58 -- First frame loads the actual export.')
    files["Launch.lua"] = replace(files["Launch.lua"], 'collectgarbage("setpause", 400)',
                                   'collectgarbage("incremental", 138, 225, 13)')
    files["Data/Global.lua"] = optimized
    for filename in ("Classes/ModList.lua", "Classes/ModDB.lua"):
        for check, key in (("band(flags, mod.flags) == mod.flags", "flags"),
                           ("MatchKeywordFlags(keywordFlags, mod.keywordFlags)", "keywordFlags")):
            files[filename] = replace(files[filename], check,
                                      f"(mod.{key} == 0 or {check})", 14)
    # Memoize labels of immutable enum masks, never item or skill calculations.
    tools = replace(files["Modules/ModTools.lua"], "function modLib.formatFlags(flags, src)",
        """local formattedFlags = {}
function modLib.formatFlags(flags, src)
    local memo = formattedFlags[src]
    if not memo then memo = {} formattedFlags[src] = memo end
    if memo[flags] then return memo[flags] end""")
    files["Modules/ModTools.lua"] = replace(tools, 'return ret or "-"\nend\n\nfunction modLib.formatTag(',
        'memo[flags] = ret or "-"\n    return memo[flags]\nend\n\nfunction modLib.formatTag(')

    # Drop the old closure before creating a new build on the same worker.
    bridge = lab / "compare.lua"
    bridge.write_text(replace(bridge.read_text(encoding="utf-8"),
        "        local previous = build.calcsTab", """        if calc then
            calc, base = nil, nil
            collectgarbage("collect")
        end
        local previous = build.calcsTab"""), encoding="utf-8", newline="\n")

    # Limit committed slack on growth. No maximum decrease or clipping.
    glue = lab / "index.js"
    glue.write_text(replace(glue.read_text(encoding="utf-8"), "b*(1+.2/c)",
                            "b*(1+.03/c)"), encoding="utf-8", newline="\n")
