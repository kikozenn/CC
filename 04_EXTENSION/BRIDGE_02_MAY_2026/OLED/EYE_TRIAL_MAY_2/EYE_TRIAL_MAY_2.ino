#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <math.h>

#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_RESET   -1
#define SCREEN_ADDRESS 0x3C

Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);

// =========================
// TYPES
// =========================
enum LiveBaseState {
  LIVE_IDLE,
  LIVE_READING,
  LIVE_THINKING,
  LIVE_WRITING
};

enum WarningType {
  WARN_NONE = 0,
  WARN_LOAD = 1,
  WARN_POSITIONAL = 2,
  WARN_CONTEXT = 3
};

struct EyePose {
  float x;
  float y;
  float scale;
  float rotation;
  float squint;
  float spiral;
  float melt;
  float xShape;
};

struct EyeRuntime {
  EyePose current;
  EyePose fromPose;
  EyePose targetPose;
};

struct TelemetryState {
  String status;
  int warnLoad;
  int warnPos;
  int warnCtx;
  int warnDominant;
  int warnSeverity;
  int tiredStart;
  int promptTokens;
  int fileTokens;
  int fileCount;
  float contextPct;
  unsigned long lastRxMs;
};

// =========================
// FUNCTION PROTOTYPES
// =========================
template <typename T> T clampValue(T v, T lo, T hi);
float lerpFloat(float a, float b, float t);
float easeInOut(float t);
float pseudoNoise(float x);

void fillRotatedEllipse(int cx, int cy, float rx, float ry, float angleRad);
void drawThickLine(float x0, float y0, float x1, float y1, int thickness);
void drawXShape(float cx, float cy, float size, float rotation);
void drawSpiral(float cx, float cy, float radius, float rotation, float thickness, float growth);
void drawMeltShape(float cx, float cy, float radius, float melt, float rotation);
void drawEyePose(const EyePose &p);

EyePose makeBasePose(float x, float y);
void buildBaseStateTarget(LiveBaseState state, bool leftSide, EyePose &outPose, float tSec);
void applyOverlayToPose(EyePose &pose, bool leftSide, float tSec);
EyePose interpolatePose(const EyePose &a, const EyePose &b, float t);

void setBaseState(LiveBaseState newState);
void updateEyes();
void renderEyes();

void readSerialTelemetry();
String readLineFromSerial();
String extractJsonString(const String &line, const char *key);
int extractJsonInt(const String &line, const char *key, int fallback);
float extractJsonFloat(const String &line, const char *key, float fallback);

LiveBaseState mapStatusToBaseState(const String &status);

// =========================
// CONFIG
// =========================
const float EYE_SPACING = 34.0f;
const float BASE_Y = 32.0f;
const float BASE_X_LEFT  = (SCREEN_WIDTH * 0.5f) - (EYE_SPACING * 0.5f);
const float BASE_X_RIGHT = (SCREEN_WIDTH * 0.5f) + (EYE_SPACING * 0.5f);

const uint32_t DEFAULT_TRANSITION_MS = 220;
const uint32_t IDLE_TIMEOUT_MS = 12000;

// =========================
// GLOBALS
// =========================
EyeRuntime leftEye;
EyeRuntime rightEye;

LiveBaseState currentBaseState = LIVE_IDLE;
LiveBaseState previousBaseState = LIVE_IDLE;

bool inTransition = false;
uint32_t transitionStart = 0;
uint32_t transitionDuration = DEFAULT_TRANSITION_MS;

TelemetryState telemetry = {
  "idle",
  0, 0, 0,
  0, 0,
  0,
  0, 0, 0,
  0.0f,
  0
};

String serialBuffer = "";

// =========================
// HELPERS
// =========================
template <typename T>
T clampValue(T v, T lo, T hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

float lerpFloat(float a, float b, float t) {
  return a + (b - a) * t;
}

float easeInOut(float t) {
  t = clampValue(t, 0.0f, 1.0f);
  return t * t * (3.0f - 2.0f * t);
}

float pseudoNoise(float x) {
  return sinf(x * 1.73f) * 0.6f
       + sinf(x * 2.41f + 1.7f) * 0.3f
       + sinf(x * 4.17f + 0.4f) * 0.1f;
}

// =========================
// DRAWING
// =========================
void fillRotatedEllipse(int cx, int cy, float rx, float ry, float angleRad) {
  float ca = cosf(angleRad);
  float sa = sinf(angleRad);

  int minX = (int)floor(cx - max(rx, ry) - 2);
  int maxX = (int)ceil (cx + max(rx, ry) + 2);
  int minY = (int)floor(cy - max(rx, ry) - 2);
  int maxY = (int)ceil (cy + max(rx, ry) + 2);

  for (int y = minY; y <= maxY; y++) {
    for (int x = minX; x <= maxX; x++) {
      float dx = x - cx;
      float dy = y - cy;

      float xr =  dx * ca + dy * sa;
      float yr = -dx * sa + dy * ca;

      float eq = (xr * xr) / (rx * rx + 0.0001f) + (yr * yr) / (ry * ry + 0.0001f);
      if (eq <= 1.0f) {
        display.drawPixel(x, y, SSD1306_WHITE);
      }
    }
  }
}

void drawThickLine(float x0, float y0, float x1, float y1, int thickness) {
  for (int dx = -thickness / 2; dx <= thickness / 2; dx++) {
    for (int dy = -thickness / 2; dy <= thickness / 2; dy++) {
      display.drawLine((int)x0 + dx, (int)y0 + dy, (int)x1 + dx, (int)y1 + dy, SSD1306_WHITE);
    }
  }
}

void drawXShape(float cx, float cy, float size, float rotation) {
  float ca = cosf(rotation);
  float sa = sinf(rotation);
  float d = size * 0.7f;

  float ax = -d, ay = -d;
  float bx =  d, by =  d;
  float cx1 = -d, cy1 =  d;
  float dx1 =  d, dy1 = -d;

  float rax = ax * ca - ay * sa;
  float ray = ax * sa + ay * ca;
  float rbx = bx * ca - by * sa;
  float rby = bx * sa + by * ca;
  float rcx = cx1 * ca - cy1 * sa;
  float rcy = cx1 * sa + cy1 * ca;
  float rdx = dx1 * ca - dy1 * sa;
  float rdy = dx1 * sa + dy1 * ca;

  drawThickLine(cx + rax, cy + ray, cx + rbx, cy + rby, 2);
  drawThickLine(cx + rcx, cy + rcy, cx + rdx, cy + rdy, 2);
}

void drawSpiral(float cx, float cy, float radius, float rotation, float thickness, float growth) {
  const int steps = 70;
  float prevX = cx;
  float prevY = cy;

  for (int i = 1; i < steps; i++) {
    float t = (float)i / (float)(steps - 1);
    float angle = rotation + t * (4.8f * PI);
    float r = radius * t * growth;
    float x = cx + cosf(angle) * r;
    float y = cy + sinf(angle) * r;
    drawThickLine(prevX, prevY, x, y, (int)thickness);
    prevX = x;
    prevY = y;
  }
}

void drawMeltShape(float cx, float cy, float radius, float melt, float rotation) {
  fillRotatedEllipse((int)cx, (int)cy, radius, radius, rotation);

  int dripCount = 3;
  for (int i = 0; i < dripCount; i++) {
    float phase = (float)i / (float)(dripCount - 1);
    float dx = lerpFloat(-radius * 0.55f, radius * 0.55f, phase);
    float dripLen = melt * radius * (0.8f + 0.5f * phase);
    float dripW = radius * (0.16f + 0.07f * (1.0f - phase));

    fillRotatedEllipse((int)(cx + dx), (int)(cy + radius * 0.8f + dripLen * 0.45f),
                       dripW, dripLen * 0.55f + 1.5f, 0.0f);
  }

  if (melt > 0.05f) {
    fillRotatedEllipse((int)cx, (int)(cy + radius * 0.5f + melt * radius * 0.35f),
                       radius * 0.85f, radius * (0.35f + melt * 0.2f), 0.0f);
  }
}

void drawEyePose(const EyePose &p) {
  float baseR = 8.0f * p.scale;
  float featureWeight = max(max(p.squint, p.spiral), max(p.melt, p.xShape));
  float circleWeight = 1.0f - clampValue(featureWeight, 0.0f, 1.0f);

  if (circleWeight > 0.01f) {
    float rx = baseR;
    float ry = baseR * (1.0f - 0.65f * p.squint);
    if (p.squint > 0.0f) {
      ry = max(2.0f, ry);
    }
    fillRotatedEllipse((int)p.x, (int)p.y, rx, ry, p.rotation);
  }

  if (p.squint > 0.01f) {
    float rx = baseR * 1.15f;
    float ry = max(2.0f, baseR * (0.22f + 0.2f * (1.0f - p.squint)));
    fillRotatedEllipse((int)p.x, (int)p.y, rx, ry, p.rotation);
  }

  if (p.spiral > 0.01f) {
    float spiralRadius = baseR * (0.8f + 0.6f * p.spiral);
    drawSpiral(p.x, p.y, spiralRadius, p.rotation, 2, 1.0f);
  }

  if (p.melt > 0.01f) {
    drawMeltShape(p.x, p.y, baseR, p.melt, p.rotation);
  }

  if (p.xShape > 0.01f) {
    drawXShape(p.x, p.y, baseR * (1.2f + 0.4f * p.xShape), p.rotation);
  }
}

// =========================
// POSE GENERATION
// =========================
EyePose makeBasePose(float x, float y) {
  EyePose p;
  p.x = x;
  p.y = y;
  p.scale = 1.0f;
  p.rotation = 0.0f;
  p.squint = 0.0f;
  p.spiral = 0.0f;
  p.melt = 0.0f;
  p.xShape = 0.0f;
  return p;
}

void buildBaseStateTarget(LiveBaseState state, bool leftSide, EyePose &outPose, float tSec) {
  float baseX = leftSide ? BASE_X_LEFT : BASE_X_RIGHT;
  float sideSign = leftSide ? -1.0f : 1.0f;

  outPose = makeBasePose(baseX, BASE_Y);

  switch (state) {
    case LIVE_IDLE: {
      outPose.y = BASE_Y + sinf(tSec * 1.0f + (leftSide ? 0.0f : 0.7f)) * 0.8f;
      outPose.scale = 0.96f + 0.02f * sinf(tSec * 0.9f);
      break;
    }

    case LIVE_READING: {
      float cycle = fmod(tSec, 2.0f);
      float scanStart = -9.0f;
      float scanEnd = 9.0f;

      if (cycle < 1.6f) {
        float s = cycle / 1.6f;
        outPose.x = baseX + lerpFloat(scanStart, scanEnd, s);
      } else {
        outPose.x = baseX + scanEnd;
      }

      outPose.y = BASE_Y + 1.0f;
      outPose.scale = 0.95f;
      outPose.squint = 0.35f;
      break;
    }

    case LIVE_THINKING: {
      float cycle = fmod(tSec, 3.0f);

      if (cycle < 1.1f) {
        float s = easeInOut(cycle / 1.1f);
        outPose.y = lerpFloat(BASE_Y, 19.0f, s);
      } else {
        float s = cycle - 1.1f;
        outPose.y = 19.0f;
        outPose.x = baseX + sinf(s * 1.7f) * 3.8f;
      }

      outPose.scale = 0.86f;
      break;
    }

    case LIVE_WRITING: {
      float jitter = sinf(tSec * 18.0f + (leftSide ? 0.2f : 1.0f)) * 1.6f;
      float pulse = 1.06f + 0.06f * sinf(tSec * 5.0f + (leftSide ? 0.0f : 0.7f));
      outPose.x = baseX + jitter;
      outPose.scale = pulse;
      break;
    }
  }
}

void applyOverlayToPose(EyePose &pose, bool leftSide, float tSec) {
  float sideSign = leftSide ? -1.0f : 1.0f;

  // Initial tired-start overlay
  if (telemetry.tiredStart > 0) {
    pose.y += 2.0f;
    pose.scale *= 0.92f;
    pose.squint = max(pose.squint, 0.45f);
  }

  int sev = telemetry.warnSeverity;
  sev = clampValue(sev, 0, 3);

  switch (telemetry.warnDominant) {
    case WARN_LOAD: {
      if (sev >= 1) {
        pose.y += 1.0f * sev;
        pose.scale *= (1.0f - 0.03f * sev);
        pose.squint = max(pose.squint, 0.25f + 0.15f * sev);
      }

      if (sev >= 2) {
        float droop = 0.8f * sinf(tSec * 1.3f + (leftSide ? 0.0f : 0.5f));
        pose.y += droop;
      }

      if (sev >= 3) {
        pose.melt = max(pose.melt, 0.35f);
        pose.rotation += 0.05f * sideSign;
      }
      break;
    }

    case WARN_POSITIONAL: {
      if (sev >= 1) {
        pose.x += sinf(tSec * 6.0f + (leftSide ? 0.0f : 0.8f)) * 1.5f;
        pose.squint = max(pose.squint, 0.35f);
      }

      if (sev >= 2) {
        pose.x += sinf(tSec * 15.0f + (leftSide ? 0.2f : 1.3f)) * 1.2f;
        pose.scale *= 0.94f;
        pose.rotation += 0.12f * sideSign;
      }

      if (sev >= 3) {
        pose.spiral = max(pose.spiral, 0.85f);
        pose.rotation += tSec * 0.35f;
        pose.y += sinf(tSec * 9.0f) * 1.8f;
      }
      break;
    }

    case WARN_CONTEXT: {
      if (sev >= 1) {
        pose.scale *= 0.96f;
        pose.y += 0.8f;
      }

      if (sev >= 2) {
        pose.melt = max(pose.melt, 0.20f);
        pose.squint = max(pose.squint, 0.30f);
      }

      if (sev >= 3) {
        pose.melt = max(pose.melt, 0.55f);
        pose.rotation += 0.08f * sideSign;
        pose.y += 1.5f;
      }
      break;
    }

    case WARN_NONE:
    default:
      break;
  }
}

EyePose interpolatePose(const EyePose &a, const EyePose &b, float t) {
  EyePose p;
  p.x        = lerpFloat(a.x,        b.x,        t);
  p.y        = lerpFloat(a.y,        b.y,        t);
  p.scale    = lerpFloat(a.scale,    b.scale,    t);
  p.rotation = lerpFloat(a.rotation, b.rotation, t);
  p.squint   = lerpFloat(a.squint,   b.squint,   t);
  p.spiral   = lerpFloat(a.spiral,   b.spiral,   t);
  p.melt     = lerpFloat(a.melt,     b.melt,     t);
  p.xShape   = lerpFloat(a.xShape,   b.xShape,   t);
  return p;
}

// =========================
// ANIMATION CONTROL
// =========================
void setBaseState(LiveBaseState newState) {
  if (newState == currentBaseState && !inTransition) return;

  previousBaseState = currentBaseState;
  currentBaseState = newState;

  leftEye.fromPose = leftEye.current;
  rightEye.fromPose = rightEye.current;

  float tSec = millis() * 0.001f;
  buildBaseStateTarget(currentBaseState, true,  leftEye.targetPose,  tSec);
  buildBaseStateTarget(currentBaseState, false, rightEye.targetPose, tSec);

  transitionStart = millis();
  transitionDuration = DEFAULT_TRANSITION_MS;
  inTransition = true;
}

void updateEyes() {
  float tSec = millis() * 0.001f;

  EyePose leftTarget;
  EyePose rightTarget;
  buildBaseStateTarget(currentBaseState, true, leftTarget, tSec);
  buildBaseStateTarget(currentBaseState, false, rightTarget, tSec);

  applyOverlayToPose(leftTarget, true, tSec);
  applyOverlayToPose(rightTarget, false, tSec);

  if (inTransition) {
    leftEye.targetPose = leftTarget;
    rightEye.targetPose = rightTarget;

    float t = (float)(millis() - transitionStart) / (float)transitionDuration;
    float e = easeInOut(t);

    leftEye.current  = interpolatePose(leftEye.fromPose,  leftEye.targetPose, e);
    rightEye.current = interpolatePose(rightEye.fromPose, rightEye.targetPose, e);

    if (t >= 1.0f) {
      inTransition = false;
    }
  } else {
    leftEye.current = leftTarget;
    rightEye.current = rightTarget;
  }
}

void renderEyes() {
  display.clearDisplay();
  drawEyePose(leftEye.current);
  drawEyePose(rightEye.current);
  display.display();
}

// =========================
// SERIAL PARSING
// =========================
String readLineFromSerial() {
  while (Serial.available() > 0) {
    char ch = (char)Serial.read();

    if (ch == '\r') continue;

    if (ch == '\n') {
      String line = serialBuffer;
      serialBuffer = "";
      line.trim();
      return line;
    }

    if (serialBuffer.length() < 512) {
      serialBuffer += ch;
    }
  }

  return "";
}

String extractJsonString(const String &line, const char *key) {
  String pattern = "\"" + String(key) + "\":\"";
  int start = line.indexOf(pattern);
  if (start < 0) return "";

  start += pattern.length();
  int end = line.indexOf("\"", start);
  if (end < 0) return "";

  return line.substring(start, end);
}

int extractJsonInt(const String &line, const char *key, int fallback) {
  String pattern = "\"" + String(key) + "\":";
  int start = line.indexOf(pattern);
  if (start < 0) return fallback;

  start += pattern.length();
  while (start < (int)line.length() && line[start] == ' ') start++;

  int end = start;
  while (end < (int)line.length()) {
    char c = line[end];
    if ((c >= '0' && c <= '9') || c == '-' || c == '+') {
      end++;
    } else {
      break;
    }
  }

  if (end <= start) return fallback;
  return line.substring(start, end).toInt();
}

float extractJsonFloat(const String &line, const char *key, float fallback) {
  String pattern = "\"" + String(key) + "\":";
  int start = line.indexOf(pattern);
  if (start < 0) return fallback;

  start += pattern.length();
  while (start < (int)line.length() && line[start] == ' ') start++;

  int end = start;
  while (end < (int)line.length()) {
    char c = line[end];
    if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.') {
      end++;
    } else {
      break;
    }
  }

  if (end <= start) return fallback;
  return line.substring(start, end).toFloat();
}

LiveBaseState mapStatusToBaseState(const String &status) {
  String s = status;
  s.toLowerCase();

  if (s == "writing" || s == "streaming" || s == "answering") {
    return LIVE_WRITING;
  }

  if (s == "thinking" || s == "submitted" || s == "waiting") {
    return LIVE_THINKING;
  }

  if (s == "reading" || s == "composing") {
    return LIVE_READING;
  }

  return LIVE_IDLE;
}

void readSerialTelemetry() {
  String line = readLineFromSerial();
  if (line.length() == 0) return;

  if (line[0] != '{') return;

  String newStatus = extractJsonString(line, "status");
  if (newStatus.length() > 0) {
    telemetry.status = newStatus;
  }

  telemetry.warnLoad = extractJsonInt(line, "warnLoad", telemetry.warnLoad);
  telemetry.warnPos = extractJsonInt(line, "warnPos", telemetry.warnPos);
  telemetry.warnCtx = extractJsonInt(line, "warnCtx", telemetry.warnCtx);
  telemetry.warnDominant = extractJsonInt(line, "warnDominant", telemetry.warnDominant);
  telemetry.warnSeverity = extractJsonInt(line, "warnSeverity", telemetry.warnSeverity);
  telemetry.tiredStart = extractJsonInt(line, "tiredStart", telemetry.tiredStart);

  telemetry.promptTokens = extractJsonInt(line, "promptTokens", telemetry.promptTokens);
  telemetry.fileTokens = extractJsonInt(line, "fileTokens", telemetry.fileTokens);
  telemetry.fileCount = extractJsonInt(line, "fileCount", telemetry.fileCount);
  telemetry.contextPct = extractJsonFloat(line, "contextPct", telemetry.contextPct);

  telemetry.lastRxMs = millis();

  LiveBaseState newBase = mapStatusToBaseState(telemetry.status);
  setBaseState(newBase);

  Serial.print("RX status=");
  Serial.print(telemetry.status);
  Serial.print(" wd=");
  Serial.print(telemetry.warnDominant);
  Serial.print(" sev=");
  Serial.println(telemetry.warnSeverity);
}

// =========================
// SETUP / LOOP
// =========================
void setup() {
  Serial.begin(115200);
  delay(300);

  if (!display.begin(SSD1306_SWITCHCAPVCC, SCREEN_ADDRESS)) {
    Serial.println("SSD1306 allocation failed");
    for (;;) {}
  }

  display.clearDisplay();
  display.display();

  leftEye.current = makeBasePose(BASE_X_LEFT, BASE_Y);
  rightEye.current = makeBasePose(BASE_X_RIGHT, BASE_Y);
  leftEye.fromPose = leftEye.current;
  rightEye.fromPose = rightEye.current;
  leftEye.targetPose = leftEye.current;
  rightEye.targetPose = rightEye.current;

  currentBaseState = LIVE_IDLE;
  previousBaseState = LIVE_IDLE;
  telemetry.lastRxMs = millis();

  setBaseState(LIVE_IDLE);
}

void loop() {
  readSerialTelemetry();

  // Fallback to idle if telemetry stops arriving
  if (millis() - telemetry.lastRxMs > IDLE_TIMEOUT_MS) {
    telemetry.status = "idle";
    telemetry.warnLoad = 0;
    telemetry.warnPos = 0;
    telemetry.warnCtx = 0;
    telemetry.warnDominant = 0;
    telemetry.warnSeverity = 0;
    telemetry.tiredStart = 0;
    setBaseState(LIVE_IDLE);
  }

  updateEyes();
  renderEyes();
  delay(20);
}