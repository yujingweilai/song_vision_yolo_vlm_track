"use strict";
const $ = (id) => document.getElementById(id);
const view = $("view"),
  video = $("video"),
  ctx = view.getContext("2d");
const frame = document.createElement("canvas"),
  pixels = frame.getContext("2d");
const fields = $("form").elements;
let settings = {},
  stream,
  socket,
  request,
  timer,
  animation,
  epoch = 0;
let state = "idle",
  objects = [],
  results = [],
  active,
  drag,
  reference,
  uploaded = false;
const labels = {
  idle: "待机",
  loading: "载入中",
  live: "实时预览",
  edit: "定格标注",
  identifying: "模型识别中",
  connecting: "正在初始化",
  tracking: "跟踪中",
  still: "单帧结果",
};
const clamp = (x, max) => Math.max(0, Math.min(max, x));
const selected = () => objects.filter((o) => o.checked);
const jpeg = () => frame.toDataURL("image/jpeg", 0.92);

function log(message, error = false) {
  const line = document.createElement("div"),
    time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  if (error) line.className = "error";
  line.append(time, String(message));
  $("logs").prepend(line);
  if ($("logs").childElementCount > 80) $("logs").lastChild.remove();
}

async function api(path, body, signal) {
  const options = {
    signal,
    cache: "no-store",
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  };
  let data, response;
  try {
    if (location.protocol === "file:") throw new Error();
    response = await fetch(`/api/${path}`, options);
    if (!response.headers.get("content-type")?.includes("application/json")) throw new Error();
    data = await response.json();
  } catch (err) {
    if (signal?.aborted) throw err;
    setService(false);
    throw new Error("本机服务无响应或返回格式异常，请检查启动窗口并刷新页面");
  }
  if (!response.ok || data.detail)
    throw new Error(typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail) || response.statusText);
  return data;
}

function update(next = state) {
  state = next;
  const editing = state === "edit",
    visible = !["idle", "loading"].includes(state);
  const running = ["tracking", "still"].includes(state);
  $("status").textContent = labels[state];
  $("status").classList.toggle("active", visible);
  view.hidden = !visible;
  view.classList.toggle("editing", editing);
  $("empty").hidden = visible;
  $("size").textContent = visible ? `${frame.width} × ${frame.height}` : "";
  $("stop").disabled = state === "idle";
  $("snapshot").disabled = !visible;
  $("live").disabled = !stream || state === "live" || state === "loading";
  $("freeze").disabled = state !== "live" && !running;
  $("live").hidden = $("live").disabled;
  $("freeze").hidden = $("freeze").disabled;
  $("open").classList.toggle("primary", state === "idle");
  $("identify").disabled = $("query").disabled || (!editing && state !== "live");
  $("identify").textContent = editing ? "识别当前图片 · VLM" : "定格并识别 · VLM";
  $("clear").disabled = !editing || !objects.length;
  $("mode").disabled = running || state === "connecting";
  $("start").disabled = $("settings").disabled || !editing || !selected().length;
  $("start").textContent = !uploaded ? "确认并开始跟踪" : stream ? "用图片跟踪摄像头目标" : "确认并检测单帧";
  $("count").textContent = running ? results.length : selected().length;
  for (const input of $("targets").querySelectorAll("input,button")) input.disabled = !editing;
}

function interrupt() {
  epoch++;
  cancelAnimationFrame(animation);
  clearTimeout(timer);
  request?.abort();
  request = drag = null;
  const old = socket;
  socket = null;
  old?.close();
  for (const id of ["fps", "ms", "actual"]) $(id).textContent = "—";
  return epoch;
}

function list() {
  $("targets").replaceChildren();
  objects.forEach((o, index) => {
    const row = document.createElement("div");
    row.className = "target";
    row.dataset.index = index;
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = o.checked;
    check.setAttribute("aria-label", `选择目标 ${index + 1}`);
    check.onchange = () => {
      o.checked = check.checked;
      update();
      paint();
    };
    row.append(check);
    for (const key of ["name", "english"]) {
      const input = document.createElement("input");
      input.placeholder = key === "name" ? "目标名称" : "英文名";
      input.setAttribute("aria-label", input.placeholder);
      input.value = o[key];
      input.oninput = () => {
        o[key] = input.value;
        paint();
      };
      row.append(input);
    }
    const remove = document.createElement("button");
    remove.textContent = "删除";
    remove.onclick = () => {
      objects.splice(index, 1);
      active = null;
      list();
    };
    row.onfocusin = () => {
      active = o;
      paint();
    };
    row.append(remove);
    $("targets").append(row);
  });
  update();
  paint();
}

function capture(source, width, height) {
  if (width !== frame.width || height !== frame.height) {
    view.width = frame.width = width;
    view.height = frame.height = height;
  }
  pixels.drawImage(source, 0, 0, width, height);
}

function paint() {
  if (view.hidden) return;
  ctx.drawImage(frame, 0, 0);
  if (!$("overlay").checked) return;
  const scale = view.width / (view.clientWidth || view.width);
  const editing = state === "edit";
  const boxes = ["tracking", "still"].includes(state) ? results : objects;
  ctx.font = `600 ${13 * scale}px sans-serif`;
  ctx.lineWidth = 2 * scale;
  for (const o of boxes) {
    const [x, y, r, b] = o.bbox;
    const color = o.checked === false ? "#a9b2bc" : editing && o === active ? "#ffcf70" : "#56ebc1";
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.strokeRect(x, y, r - x, b - y);
    const text = `${o.id != null ? "#" + o.id + " " : ""}${o.name || o.english || "目标"}${o.conf != null ? " " + Math.round(o.conf * 100) + "%" : ""}`;
    const w = ctx.measureText(text).width + 10 * scale,
      h = 21 * scale;
    const left = Math.max(0, Math.min(x, view.width - w)),
      top = y >= h ? y - h : y;
    ctx.fillRect(left, top, w, h);
    if (editing)
      for (const a of [x, r]) for (const c of [y, b]) ctx.fillRect(a - 4 * scale, c - 4 * scale, 8 * scale, 8 * scale);
    ctx.fillStyle = "#081422";
    ctx.fillText(text, left + 5 * scale, top + 15 * scale);
  }
  if (editing)
    for (const row of $("targets").children) row.classList.toggle("active", objects[row.dataset.index] === active);
}

function stop() {
  interrupt();
  stream?.getTracks().forEach((t) => t.stop());
  stream = video.srcObject = reference = active = null;
  uploaded = false;
  results = objects = [];
  update("idle");
  list();
}

function preview() {
  interrupt();
  uploaded = false;
  reference = active = null;
  objects = results = [];
  function draw() {
    if (video.readyState >= 2) {
      capture(video, video.videoWidth, video.videoHeight);
      if (state !== "live") update("live");
      paint();
    }
    animation = requestAnimationFrame(draw);
  }
  update("loading");
  list();
  draw();
}

async function cameras() {
  if (!navigator.mediaDevices) return;
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === "videoinput" && d.deviceId,
    );
    const current = $("camera").value;
    $("camera").replaceChildren(new Option("默认摄像头", ""));
    devices.forEach((d, i) => $("camera").add(new Option(d.label || `摄像头 ${i + 1}`, d.deviceId)));
    if (current && !devices.some((d) => d.deviceId === current)) $("camera").add(new Option("已保存的摄像头", current));
    $("camera").value = current;
  } catch (err) {
    log(err.message, true);
  }
}

async function openCamera() {
  stop();
  const token = epoch;
  update("loading");
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("请使用 localhost 或 HTTPS 并允许摄像头权限");
    const [width, height] = $("resolution").value.split("x").map(Number);
    const id = $("camera").value;
    const media = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: width }, height: { ideal: height }, ...(id ? { deviceId: { exact: id } } : {}) },
    });
    if (token !== epoch) return media.getTracks().forEach((t) => t.stop());
    stream = video.srcObject = media;
    media.getVideoTracks()[0].onended = () => {
      if (stream === media) {
        stop();
        log("摄像头已断开", true);
      }
    };
    await video.play();
    if (token !== epoch) return;
    preview();
    cameras();
    log("摄像头已开启，仅本地预览");
  } catch (err) {
    if (token !== epoch) return;
    stop();
    log(`无法开启摄像头，请检查权限及设备：${err.message}`, true);
  }
}

function freeze() {
  interrupt();
  objects = results.map(({ name, english, bbox }) => ({ name, english, bbox: [...bbox], checked: true }));
  results = [];
  active = null;
  reference = jpeg();
  $("overlay").checked = true;
  update("edit");
  list();
}

$("open").onclick = openCamera;
$("camera").onchange = $("resolution").onchange = () => {
  if (stream || state === "loading") openCamera();
};
navigator.mediaDevices?.addEventListener("devicechange", cameras);
$("stop").onclick = () => {
  stop();
  log("已停止并释放画面来源");
};
$("live").onclick = preview;
$("freeze").onclick = freeze;
$("overlay").onchange = paint;
$("clear").onclick = () => {
  objects = [];
  active = null;
  list();
};
$("clean").onclick = () => $("logs").replaceChildren();
$("snapshot").onclick = () => {
  const link = document.createElement("a");
  link.href = view.toDataURL("image/png");
  link.download = `SmartVision-${Date.now()}.png`;
  link.click();
};
$("upload").onclick = () => $("file").click();
$("file").onchange = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = "";
  const token = interrupt();
  update("loading");
  try {
    const image = await createImageBitmap(file);
    try {
      if (token !== epoch) return;
      const ratio = Math.min(1, 1920 / Math.max(image.width, image.height));
      capture(image, Math.max(1, Math.round(image.width * ratio)), Math.max(1, Math.round(image.height * ratio)));
    } finally {
      image.close();
    }
    uploaded = true;
    results = [];
    freeze();
    log(stream ? "图片作为参考帧，确认后将跟踪摄像头画面" : "已导入图片，可进行单帧检测");
  } catch (err) {
    if (token === epoch) {
      stop();
      log(`无法读取图片：${err.message}`, true);
    }
  }
};
window.addEventListener("pagehide", stop);
window.addEventListener("resize", paint);

function position(event) {
  const rect = view.getBoundingClientRect();
  return [
    clamp(((event.clientX - rect.left) * view.width) / rect.width, view.width),
    clamp(((event.clientY - rect.top) * view.height) / rect.height, view.height),
  ];
}
view.onpointerdown = (event) => {
  if (state !== "edit" || drag || event.button !== 0 || !$("overlay").checked) return;
  const [x, y] = position(event),
    radius = (10 * view.width) / view.clientWidth;
  view.setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, x, y };
  for (const o of [...objects].reverse()) {
    const [l, t, r, b] = o.bbox;
    const dx = Math.abs(x - l) < radius,
      dy = Math.abs(y - t) < radius;
    if ((dx || Math.abs(x - r) < radius) && (dy || Math.abs(y - b) < radius)) {
      Object.assign(drag, { x: dx ? r : l, y: dy ? b : t, original: o.bbox });
    } else if (l <= x && x <= r && t <= y && y <= b) {
      Object.assign(drag, { move: true, original: o.bbox });
    } else continue;
    active = o;
    return paint();
  }
  active = { name: `目标 ${objects.length + 1}`, english: "", checked: true, bbox: [x, y, x, y] };
  objects.push(active);
};
view.onpointermove = (event) => {
  if (drag?.id !== event.pointerId) return;
  const [x, y] = position(event);
  if (drag.move) {
    const [l, t, r, b] = drag.original;
    const a = clamp(l + x - drag.x, view.width - r + l),
      c = clamp(t + y - drag.y, view.height - b + t);
    active.bbox = [a, c, a + r - l, c + b - t];
  } else active.bbox = [Math.min(x, drag.x), Math.min(y, drag.y), Math.max(x, drag.x), Math.max(y, drag.y)];
  paint();
};
view.onlostpointercapture = (event) => {
  if (drag?.id !== event.pointerId) return;
  const [l, t, r, b] = active.bbox.map(Math.round);
  if (r - l < 3 || b - t < 3) {
    if (drag.original) active.bbox = drag.original;
    else {
      objects.pop();
      active = null;
    }
  } else active.bbox = [l, t, r, b];
  drag = null;
  list();
};

async function identify(query) {
  if (state === "live") freeze();
  const token = interrupt();
  request = new AbortController();
  update("identifying");
  log("正在识别定格帧…");
  try {
    const data = await api("identify", { image: reference, query }, request.signal);
    if (token !== epoch) return;
    const found = data.objects
      .map((o) => ({
        ...o,
        checked: true,
        bbox: o.bbox.map((v, i) => clamp(Math.round(v), i % 2 ? frame.height : frame.width)),
      }))
      .filter(({ bbox: [x, y, r, b] }) => r > x && b > y);
    if (found.length) objects = found;
    active = null;
    log(found.length ? `识别到 ${found.length} 个目标，请检查框选并手动确认` : "未发现新目标，可手动画框");
  } catch (err) {
    if (token === epoch) log(err.message, true);
  } finally {
    if (token === epoch) {
      request = null;
      update("edit");
      list();
    }
  }
}
$("identify").onclick = () => {
  if (objects.length && !confirm("识别成功后将替换现有标注，继续吗？")) return;
  identify($("query").value.trim());
};

$("start").onclick = () => {
  const mode = $("mode").value;
  const targets = selected().map((o) => ({ name: o.name.trim(), english: o.english.trim(), bbox: o.bbox }));
  if (targets.some((o) => !o.name || (mode === "text" && !o.english)))
    return log("请填写目标名称，文本模式还需英文名", true);
  const token = interrupt();
  update("connecting");
  const recover = settings.auto_recover && settings.has_key && stream;
  // Keep the displayed frame paired with its boxes while inference is pending.
  const pending = document.createElement("canvas");
  const buffer = pending.getContext("2d");
  const ws = (socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`));
  let lost,
    last,
    ready = false;
  function fail(message) {
    if (token !== epoch) return;
    if (ready) freeze();
    else {
      interrupt();
      update("edit");
    }
    log(`跟踪已中断：${message}`, true);
  }
  function send(data) {
    if (token !== epoch) return;
    try {
      ws.send(JSON.stringify(data));
      timer = setTimeout(() => fail("等待服务响应超时"), 120000);
    } catch (err) {
      fail(err.message);
    }
  }
  function next() {
    if (token !== epoch) return;
    if (!stream) return send({ type: "frame", image: reference });
    if (video.readyState < 2) return fail("摄像头画面不可用");
    if (pending.width !== video.videoWidth) pending.width = video.videoWidth;
    if (pending.height !== video.videoHeight) pending.height = video.videoHeight;
    buffer.drawImage(video, 0, 0);
    send({ type: "frame", image: pending.toDataURL("image/jpeg", 0.92) });
  }
  ws.onopen = () => send({ type: "start", image: reference, objects: targets, mode });
  ws.onclose = () => {
    if (token !== epoch) return;
    setService(false);
    fail("本机连接已关闭，请检查服务后刷新页面");
  };
  ws.onmessage = (event) => {
    if (token !== epoch) return;
    clearTimeout(timer);
    try {
      const data = JSON.parse(event.data);
      if (data.detail) return fail(data.detail);
      if (data.type === "ready" && !ready) {
        ready = true;
        log("本地跟踪器已就绪");
        return next();
      }
      if (data.type !== "result" || !ready) return fail("无效响应");
      if (stream) capture(pending, pending.width, pending.height);
      results = data.boxes;
      const now = performance.now();
      $("fps").textContent = last ? (1000 / (now - last)).toFixed(1) : "—";
      last = now;
      $("ms").textContent = `${Math.round(data.ms)} ms`;
      $("actual").textContent = data.mode;
      update(stream ? "tracking" : "still");
      paint();
      if (!stream) {
        socket = null;
        ws.onclose = ws.onerror = null;
        ws.close();
        return;
      }
      lost = results.length ? null : (lost ?? now);
      if (recover && settings.auto_recover && lost != null && now - lost >= 5000) {
        freeze();
        log("目标丢失 5 秒，自动识别一次，请重新确认");
        return identify(targets.map((o) => o.name).join("、"));
      }
      animation = requestAnimationFrame(next);
    } catch (err) {
      fail(err.message);
    }
  };
};

function setService(online) {
  $("settings").disabled = !online;
  $("offline").hidden = online;
  $("service").textContent = online ? "本机在线" : "仅预览";
  $("service").classList.toggle("error", !online);
  $("cloud").textContent = !online ? "不可用" : settings.has_key ? "已配置" : "请在设置中填写密钥";
  $("query").disabled = !online || !settings.has_key;
  update();
}
function apply(data) {
  settings = data;
  setService(true);
  $("recovery").textContent =
    settings.auto_recover && settings.has_key
      ? "已开启云端找回：全部丢失 5 秒后发送一帧，需重新确认。"
      : "自动找回已关闭 · 本地 CPU 推理";
}
$("settings").onclick = () => {
  for (const field of fields) {
    if (!field.name) continue;
    if (field.type === "checkbox") field.checked = Boolean(settings[field.name]);
    else field.value = settings[field.name] ?? field.defaultValue ?? "";
  }
  fields.key.placeholder = settings.has_key ? "已保存，留空保持不变" : "尚未设置";
  fields.key.disabled = false;
  $("notice").textContent = "";
  $("dialog").showModal();
};
fields.clear_key.onchange = () => {
  fields.key.value = "";
  fields.key.disabled = fields.clear_key.checked;
};
$("close").onclick = () => $("dialog").close();
$("dialog").onclose = () => {
  fields.key.value = "";
};
async function configure(save) {
  const body = {};
  if (save) {
    Object.assign(body, settings, { camera: $("camera").value, resolution: $("resolution").value });
    for (const field of fields)
      if (field.name)
        body[field.name] =
          field.type === "checkbox"
            ? field.checked
            : field.type === "number"
              ? field.valueAsNumber
              : field.value.trim();
    body.imgsz = Number(body.imgsz);
  }
  $("test").disabled = $("save").disabled = $("close").disabled = true;
  $("dialog").oncancel = (e) => e.preventDefault();
  $("notice").textContent = save ? "保存中…" : "连接测试中…";
  try {
    const data = await api(save ? "settings" : "test", body);
    if (save) {
      apply(data);
      $("dialog").close();
      log("设置已保存，下次启动跟踪时生效");
    } else $("notice").textContent = data.message || "连接成功";
  } catch (err) {
    $("notice").textContent = err.message;
  } finally {
    $("test").disabled = $("save").disabled = $("close").disabled = false;
    $("dialog").oncancel = null;
  }
}
$("form").onsubmit = (event) => {
  event.preventDefault();
  configure(true);
};
$("test").onclick = () => configure(false);
async function init() {
  $("settings").disabled = true;
  try {
    const data = await api("settings");
    apply(data);
    if (!epoch) {
      if (data.camera) $("camera").add(new Option("已保存的摄像头", data.camera, true, true));
      if (data.resolution) {
        if (![...$("resolution").options].some((o) => o.value === data.resolution))
          $("resolution").add(new Option(data.resolution, data.resolution));
        $("resolution").value = data.resolution;
      }
    }
    log("工作台就绪，预览不会自动上传图片");
  } catch (err) {
    setService(false);
    log(`设置读取失败：${err.message}`, true);
  } finally {
    cameras();
  }
}
init();
