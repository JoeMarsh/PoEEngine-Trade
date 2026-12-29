async function boot(factory, files, bridge) {
  const lua = await factory.getLuaModule();
  const folders = new Set();
  for (const name of Object.keys(files)) {
    const dir = name.slice(0,name.lastIndexOf("/")+1);
    if (dir && !folders.has(dir)) {
      let prefix = "";
      for (const component of dir.split("/")) {
        if (!component) continue;
        prefix += component+"/";
        if (!folders.has(prefix)) {
          lua.module.FS.mkdir("/"+prefix.slice(0,-1));
          folders.add(prefix);
        }
      }
    }
    lua.module.FS.writeFile("/"+name, files[name]);
    delete files[name];
  }
  const engine = await factory.createEngine({injectObjects:false, enableProxy:false});
  engine.doStringSync(String.raw`
    package.path = "/?.lua;/?/init.lua"
    -- LuaJIT formats integral rolls as "30". Lua 5.4's "30.0" breaks integer mod patterns.
    local str, sub = tostring, string.gsub
    local function numeric(x)
      if type(x)=="number" then return math.tointeger(x) or x end
      return x
    end
    tostring=function(x) return str(numeric(x)) end
    string.gsub=function(s,p,r,n)
      if type(r)=="function" then
        local fn=r
        r=function(...) return numeric(fn(...)) end
      end
      return sub(s,p,numeric(r),n)
    end
    function __opt(x,k) if x~=nil then return x[k] end end
    function __opt_call(x,k,...) if x~=nil then return x[k](x,...) end end
    local fmt=string.format
    string.format=function(s,...)
      local ok,r=pcall(fmt,s,...)
      if ok then return r end
      local a,i=table.pack(...),0
      for kind in s:gmatch("%%[-+#0 %d%.]*([%a%%])") do
        if kind~="%" then
          i=i+1
          if kind:match("[diouxXc]") and type(a[i])=="number" then a[i]=math.tointeger(math.modf(a[i])) or 0 end
        end
      end
      local pass,val=pcall(fmt,s,table.unpack(a,1,a.n))
      if not pass then error(s.." "..tostring(a[1]).." "..tostring(a[2]).." "..val) end
      return val
    end
    loadstring = load
    unpack = table.unpack
    math.pow = function(x,y) return x^y end
    math.atan2 = math.atan
    jit = {opt={start=function() end}, off=function() end}
    local function int(x) return math.floor(x) & 0xffffffff end
    local function signed(x) if x>=0x80000000 then return x-0x100000000 end return x end
    bit = {
      tobit=function(x) return signed(int(x)) end,
      lshift=function(a,b) return signed(int(int(a) << (b&31))) end,
      rshift=function(a,b) return int(a) >> (b&31) end,
      bnot=function(a) return signed(int(~int(a))) end
    }
    for k,f in pairs({band=function(a,b) return a&b end, bor=function(a,b) return a|b end, bxor=function(a,b) return a~b end}) do
      bit[k]=function(a,...)
        local n=int(a)
        for i=1,select("#",...) do n=f(n,int(select(i,...))) end
        return signed(n)
      end
    end
    package.loaded.bit = bit
    package.loaded.ffi = nil
  ` + bridge);
  // Keep the loaded tree in the old generation, collect short-lived swap environments.
  engine.doStringSync('collectgarbage("generational", 6, 100)');
  // These static sources are consumed by the one-time Data/Main loader.
  // Keep the parsed definitions and release the duplicate MEMFS text.
  for (const name of ["ModCache", "ModScalability", "ModItemExclusive", "ModItem", "Gems"]) {
    lua.module.FS.unlink("/Data/"+name+".lua");
  }
  for (const name of lua.module.FS.readdir("/Data/Skills")) {
    if (name.endsWith(".lua")) lua.module.FS.unlink("/Data/Skills/"+name);
  }
  const compare = engine.global.get("compareJson");
  return request => JSON.parse(compare(JSON.stringify(request)));
}
