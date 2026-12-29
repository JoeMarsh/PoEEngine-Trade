const panel = document.createElement("details");
panel.innerHTML = '<summary>PoB2 · optional Overlay connection</summary>' +
  '<label>Local port <input type="number" min="1024" max="65535" value="47821"></label>' +
  '<label>Sync token <input type="password" autocomplete="off"></label>' +
  '<label><input type="checkbox" checked> Help Overlay with large searches</label>' +
  '<button>Use Overlay</button> <button>Browser only</button><small></small>';
document.querySelector("main").append(panel);
const [port,token,assist] = panel.querySelectorAll("input");
const [link,unlink] = panel.querySelectorAll("button");
const info = panel.querySelector("small");
async function status() {
  const {pobLink} = await chrome.storage.session.get("pobLink");
  info.textContent = pobLink ? " Matching builds use Overlay this session. Reload Trade after changing." : " Browser workers";
  assist.checked = pobLink?.assist ?? true;
  port.value = pobLink?.port || 47821;
}
assist.onchange = async () => {
  const {pobLink} = await chrome.storage.session.get("pobLink");
  if (pobLink) {
    await chrome.storage.session.set({pobLink:{...pobLink,assist:assist.checked}});
    await status();
  }
};
link.onclick = async () => {
  if (!token.value.trim() || !port.value || !port.checkValidity()) return;
  if (!await chrome.permissions.request({origins:["http://127.0.0.1/*"]})) {
    info.textContent = " Access declined. Browser workers remain available.";
    return;
  }
  await chrome.storage.session.set({pobLink:{port:port.valueAsNumber,token:token.value.trim(),assist:assist.checked}});
  token.value = "";
  await status();
};
unlink.onclick = async () => {await chrome.storage.session.remove("pobLink"); await chrome.permissions.remove({origins:["http://127.0.0.1/*"]}); await status();};
status();
