const workers = new Map();
let number = 0;
function createLane(lane) {
  const worker = new Worker("worker.js");
  const replies = new Map();
  worker.onmessage = ({data:{id, result, bytes}}) => {
    replies.get(id)?.({...result, heapBytes:bytes, lane});
    replies.delete(id);
    if (!replies.size) clearTimeout(entry.deadline);
    if (!replies.size && workers.get(lane) === entry) entry.idle = setTimeout(() => {
      if (workers.get(lane) !== entry || replies.size) return;
      worker.terminate();
      workers.delete(lane);
    }, lane ? 12000 : 45000);
  };
  worker.onerror = () => {
    clearTimeout(entry.idle);
    clearTimeout(entry.deadline);
    if (workers.get(lane) === entry) workers.delete(lane);
    for (const reply of replies.values()) reply({reset:true});
    replies.clear();
    worker.terminate();
  };
  const entry = {worker,replies};
  workers.set(lane,entry);
  return entry;
}
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg.previewRequest || sender.tab) return;
  if (!Number.isInteger(msg.lane) || msg.lane < 0 || msg.lane > 3 || !msg.key) return;
  const current = workers.get(msg.lane);
  if (!msg.xml && current?.key !== msg.key) {
    reply({needBuild:true});
    return;
  }
  const entry = current || createLane(msg.lane);
  if (msg.xml) entry.key = msg.key;
  const {worker,replies,idle} = entry;
  clearTimeout(idle);
  const id = ++number;
  if (!replies.size) entry.deadline = setTimeout(worker.onerror, 55000);
  replies.set(id, reply);
  worker.postMessage({id,xml:msg.xml,query:msg.previewRequest});
  return true;
});
