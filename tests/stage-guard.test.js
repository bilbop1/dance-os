// Run with node --test tests/stage-guard.test.js. No camera or browser required.
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function studio() {
  const source = readFileSync(join(__dirname, "../static/js/app.js"), "utf8");
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, classList: { add() {}, remove() {} },
      addEventListener(type, listener) { this[type] = listener; },
    });
    return nodes.get(id);
  };
  const stage = element("stage");
  stage.dataset.stage = "OBSERVE";
  const camera = { active: true, getTracks: () => [{ stop: () => { camera.active = false; } }] };
  class Recorder {
    static isTypeSupported() { return true; }
    mimeType = "Video/MP4";
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; }
  }
  const app = {
    Blob, MediaRecorder: Recorder, DualCamManager: class {}, navigator: {},
    document: {
      querySelector: element, querySelectorAll: () => [stage],
      addEventListener() {}, createElement: () => ({}),
    },
    window: { MediaRecorder: Recorder, addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem() {} }, URL: { createObjectURL: () => "blob:sample" },
    setTimeout(fn) { app.fallback = fn; return 1; }, clearTimeout() {},
    camera, stage, element,
  };
  // Load the actual controller with simulated device, DOM and playback dependencies.
  vm.runInNewContext(source.replace(/^import .*;$/gm, "") + '\n' + [
    "globalThis.session = state;",
    "state.dance = {dance_id:'clip'}; state.webcamStream = camera;",
    "state.engine = {state:{stage:'SHOOT_100'}, start(){}, pause(){},",
    "  setStage(next){this.state.stage = next; return {speed:1, seekSec:0};}};",
    "setTheme = syncAudioSpeedTrack = seekTo = renderCurrentFrame = updateUIForStage = () => {};",
    "showToast = text => { globalThis.notice = text; };",
    "wireEvents();",
  ].join("\n"), app);
  element("#startLearnBtn").click();
  return app;
}

test("stage changes wait for the stop event and keep the take", async () => {
  const app = studio();
  const { session, stage, element } = app;
  const recorder = session.recorder;
  stage.click();
  assert.equal(app.notice, "Stop recording before switching stages");
  assert.equal(session.engine.state.stage, "SHOOT_100");
  assert.equal(recorder.state, "recording");
  await app.selectDance("another");
  assert.equal(session.dance.dance_id, "clip");
  element("#startLearnBtn").click();
  assert.equal(session.finishingTake, true);
  stage.click();
  assert.equal(session.engine.state.stage, "SHOOT_100");
  recorder.ondataavailable({ data: new Blob(["take"]) });
  recorder.onstop();
  assert.equal(element("#downloadTake").download, "take.mp4");
  stage.click();
  assert.equal(session.engine.state.stage, "OBSERVE");
  assert.equal(session.pendingTakeReady, true);
});

test("failed stop ends capture and recovers buffered video without a stop event", () => {
  const app = studio();
  const recorder = app.session.recorder;
  recorder.stop = () => { throw new Error("interrupted"); };
  app.element("#startLearnBtn").click();
  assert.equal(app.camera.active, false);
  recorder.ondataavailable({ data: new Blob(["tail"]) });
  app.fallback();
  assert.equal(app.session.recording, false);
  assert.equal(app.session.finishingTake, false);
  assert.equal(app.session.pendingTakeReady, true);
  assert.equal(app.session.recorder, null);
});

test("recorder error accepts the final chunk and ignores a late fallback", () => {
  const app = studio();
  const recorder = app.session.recorder;
  recorder.onerror();
  recorder.ondataavailable({ data: new Blob(["tail"]) });
  recorder.onstop();
  app.fallback();
  assert.equal(app.session.recordedChunks.length, 1);
  assert.equal(app.session.pendingTakeReady, true);
  assert.equal(app.session.recording, false);
});
