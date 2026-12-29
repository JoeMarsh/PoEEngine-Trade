importScripts("index.js", "runtime.js");
const ready = (async () => {
  const factory = new wasmoon.LuaFactory(new URL("glue.wasm", location.href).href);
  const [files,source] = await Promise.all([
    fetch("pob.gz").then(resp=>new Response(resp.body.pipeThrough(new DecompressionStream("gzip"))).json()),
    fetch("compare.lua").then(resp=>resp.text()),
    factory.getLuaModule()
  ]);
  const run = await boot(factory, files, source);
  const {module} = await factory.getLuaModule();
  return {run,module};
})();
let loaded, active;
onmessage = async ({data:{id,xml,query}}) => {
  try {
    const {run,module} = await ready;
    if (xml) active = xml;
    if (!active) throw Error("No build");
    if (loaded !== active) query.xml = active;
    const result = run(query);
    if (result.base) loaded = active;
    else if (result.reset || query.xml) loaded = null;
    postMessage({id,result,bytes:module.HEAPU8?.byteLength});
  } catch (e) {
    loaded = null;
    postMessage({id,result:{reset:true,error:String(e).slice(0,240)}});
  }
};
