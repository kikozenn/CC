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

enum EyeShape {
  SHAPE_CIRCLE = 1,
  SHAPE_STAR   = 2,
  SHAPE_SPIRAL = 3,
  SHAPE_HALF   = 4,
  SHAPE_BAR    = 5,
  SHAPE_X      = 6,
  SHAPE_SLANT  = 7
};

struct EyeState {
  EyeShape shape;
  float x;
  float y;
  float scale;
  float rotation;
  bool leftEye;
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
// CONFIG
// =========================
const float EYE_SPACING = 44.0f;
const float BASE_Y = 32.0f;
const float BASE_X_LEFT  = (SCREEN_WIDTH * 0.5f) - (EYE_SPACING * 0.5f);
const float BASE_X_RIGHT = (SCREEN_WIDTH * 0.5f) + (EYE_SPACING * 0.5f);

const uint32_t IDLE_TIMEOUT_MS = 12000;
const uint16_t FRAME_DELAY_MS = 20;
const uint32_t PREWRITE_STAR_HOLD_MS = 650;

// =========================
// GLOBALS
// =========================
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
String previousStatus = "idle";
unsigned long lastStatusChangeMs = 0;
bool prewritePulseActive = false;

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

bool isThinkingStatus(const String &sIn) {
  String s = sIn;
  s.toLowerCase();
  return s == "thinking" || s == "submitted" || s == "waiting";
}

bool isWritingStatus(const String &sIn) {
  String s = sIn;
  s.toLowerCase();
  return s == "writing" || s == "streaming" || s == "answering";
}

bool isReadingStatus(const String &sIn) {
  String s = sIn;
  s.toLowerCase();
  return s == "reading" || s == "composing";
}

// =========================
// DRAW HELPERS
// =========================
void drawThickLine(float x0, float y0, float x1, float y1, int thickness, uint16_t color = SSD1306_WHITE) {
  for (int dx = -thickness / 2; dx <= thickness / 2; dx++) {
    for (int dy = -thickness / 2; dy <= thickness / 2; dy++) {
      display.drawLine((int)x0 + dx, (int)y0 + dy, (int)x1 + dx, (int)y1 + dy, color);
    }
  }
}

void drawCircleShapeFilled(float cx, float cy, float r) {
  display.fillCircle((int)cx, (int)cy, (int)r, SSD1306_WHITE);
}

void drawHalfLidShapeFilled(float cx, float cy, float w, float h) {
  int x = (int)(cx - w * 0.5f);
  int y = (int)(cy - h * 0.5f);
  int iw = (int)w;
  int ih = (int)h;

  display.fillRoundRect(x, y, iw, ih, 7, SSD1306_WHITE);
  display.fillRect(x - 2, (int)cy, iw + 4, ih, SSD1306_BLACK);
  display.drawRoundRect(x, y, iw, ih, 7, SSD1306_WHITE);
}

void drawBarShapeFilled(float cx, float cy, float w, float h) {
  int x = (int)(cx - w * 0.5f);
  int y = (int)(cy - h * 0.5f);
  display.fillRoundRect(x, y, (int)w, (int)h, 4, SSD1306_WHITE);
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

void drawStarShapeFilled(float cx, float cy, float radius, float rotation) {
  float px[10];
  float py[10];

  float outerR = radius;
  float innerR = radius * 0.40f;

  for (int i = 0; i < 10; i++) {
    float a = rotation + (-PI / 2.0f) + i * (PI / 5.0f);
    float r = (i % 2 == 0) ? outerR : innerR;
    px[i] = cx + cosf(a) * r;
    py[i] = cy + sinf(a) * r;
  }

  for (int i = 1; i < 9; i++) {
    display.fillTriangle((int)px[0], (int)py[0], (int)px[i], (int)py[i], (int)px[i + 1], (int)py[i + 1], SSD1306_WHITE);
  }

  for (int i = 0; i < 10; i++) {
    int j = (i + 1) % 10;
    display.drawLine((int)px[i], (int)py[i], (int)px[j], (int)py[j], SSD1306_WHITE);
  }
}

void drawSpiralShapeFilled(float cx, float cy, float radius, float rotation, int thickness) {
  display.fillCircle((int)cx, (int)cy, (int)radius, SSD1306_WHITE);

  const int steps = 90;
  float prevX = cx;
  float prevY = cy;

  for (int i = 1; i < steps; i++) {
    float t = (float)i / (float)(steps - 1);
    float angle = rotation + t * (4.8f * PI);
    float r = radius * t * 0.92f;
    float x = cx + cosf(angle) * r;
    float y = cy + sinf(angle) * r;
    drawThickLine(prevX, prevY, x, y, thickness, SSD1306_BLACK);
    prevX = x;
    prevY = y;
  }

  display.fillCircle((int)cx, (int)cy, 1, SSD1306_WHITE);
}

void drawSlantedEyeFilled(float cx, float cy, float w, float h, bool leftEye) {
  float x0 = cx - w * 0.5f;
  float x1 = cx + w * 0.5f;
  float xmL = cx - w * 0.16f;
  float xmR = cx + w * 0.16f;

  float topL = cy - h * 0.45f;
  float topR = cy - h * 0.10f;
  float botL = cy + h * 0.10f;
  float botR = cy + h * 0.42f;

  if (!leftEye) {
    topL = cy - h * 0.10f;
    topR = cy - h * 0.45f;
    botL = cy + h * 0.42f;
    botR = cy + h * 0.10f;
  }

  display.fillTriangle((int)x0, (int)cy, (int)xmR, (int)topR, (int)xmL, (int)topL, SSD1306_WHITE);
  display.fillTriangle((int)x0, (int)cy, (int)xmL, (int)botL, (int)xmR, (int)botR, SSD1306_WHITE);
  display.fillTriangle((int)x1, (int)cy, (int)xmR, (int)topR, (int)xmL, (int)topL, SSD1306_WHITE);
  display.fillTriangle((int)x1, (int)cy, (int)xmL, (int)botL, (int)xmR, (int)botR, SSD1306_WHITE);

  display.drawLine((int)x0, (int)cy, (int)xmL, (int)topL, SSD1306_WHITE);
  display.drawLine((int)xmL, (int)topL, (int)x1, (int)cy, SSD1306_WHITE);
  display.drawLine((int)x0, (int)cy, (int)xmR, (int)botR, SSD1306_WHITE);
  display.drawLine((int)xmR, (int)botR, (int)x1, (int)cy, SSD1306_WHITE);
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
    if ((c >= '0' && c <= '9') || c == '-' || c == '+') end++;
    else break;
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
    if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.') end++;
    else break;
  }

  if (end <= start) return fallback;
  return line.substring(start, end).toFloat();
}

void updateStatusTransitionFlags(String newStatus) {
  if (newStatus != previousStatus) {
    bool wasThinking = isThinkingStatus(previousStatus);
    bool nowWriting = isWritingStatus(newStatus);

    prewritePulseActive = (wasThinking && nowWriting);
    lastStatusChangeMs = millis();
    previousStatus = newStatus;
  }

  if (prewritePulseActive && millis() - lastStatusChangeMs > PREWRITE_STAR_HOLD_MS) {
    prewritePulseActive = false;
  }
}

void readSerialTelemetry() {
  String line = readLineFromSerial();
  if (line.length() == 0) return;
  if (line[0] != '{') return;

  String newStatus = extractJsonString(line, "status");
  if (newStatus.length() > 0) {
    telemetry.status = newStatus;
    updateStatusTransitionFlags(newStatus);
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
}

// =========================
// STATE MAPPING
// =========================
LiveBaseState mapStatusToBaseState(const String &status) {
  if (isWritingStatus(status)) return LIVE_WRITING;
  if (isThinkingStatus(status)) return LIVE_THINKING;
  if (isReadingStatus(status)) return LIVE_READING;
  return LIVE_IDLE;
}

EyeShape baseShapeForState(LiveBaseState state) {
  switch (state) {
    case LIVE_READING:  return SHAPE_SLANT;
    case LIVE_THINKING: return SHAPE_STAR;
    case LIVE_WRITING:  return SHAPE_CIRCLE;
    case LIVE_IDLE:
    default:            return SHAPE_CIRCLE;
  }
}

EyeShape overlayShapeFromWarnings(LiveBaseState baseState) {
  int sev = clampValue(telemetry.warnSeverity, 0, 3);

  if (millis() - telemetry.lastRxMs > IDLE_TIMEOUT_MS) return SHAPE_X;
  if (telemetry.warnDominant == WARN_CONTEXT && sev >= 3) return SHAPE_X;

  if (prewritePulseActive) return SHAPE_STAR;

  switch (telemetry.warnDominant) {
    case WARN_LOAD:
      if (sev >= 3) return SHAPE_BAR;
      if (sev >= 1) return SHAPE_HALF;
      return baseShapeForState(baseState);

    case WARN_POSITIONAL:
      if (sev >= 2) return SHAPE_SPIRAL;
      return SHAPE_SLANT;

    case WARN_CONTEXT:
      if (sev >= 2) return SHAPE_BAR;
      return SHAPE_HALF;

    case WARN_NONE:
    default:
      return baseShapeForState(baseState);
  }
}

// =========================
// ANIMATION BUILD
// =========================
EyeState buildEyeState(bool leftSide) {
  EyeState e;
  float tSec = millis() * 0.001f;
  float baseX = leftSide ? BASE_X_LEFT : BASE_X_RIGHT;
  float sidePhase = leftSide ? 0.0f : 0.85f;

  LiveBaseState baseState = mapStatusToBaseState(telemetry.status);

  e.shape = overlayShapeFromWarnings(baseState);
  e.x = baseX;
  e.y = BASE_Y;
  e.scale = 1.0f;
  e.rotation = 0.0f;
  e.leftEye = leftSide;

  // -------------------------
  // BASE MOTION
  // -------------------------
  switch (baseState) {
    case LIVE_IDLE:
      e.shape = (telemetry.warnDominant == WARN_NONE && !prewritePulseActive) ? SHAPE_CIRCLE : e.shape;
      e.x = baseX + sinf(tSec * 0.8f + sidePhase) * 1.8f;
      e.y = BASE_Y + sinf(tSec * 1.0f + sidePhase) * 1.0f;
      e.scale = 1.06f + 0.03f * sinf(tSec * 0.9f + sidePhase);
      break;

    case LIVE_READING: {
      e.shape = (telemetry.warnDominant == WARN_NONE && !prewritePulseActive) ? SHAPE_SLANT : e.shape;

      // deliberate reading scan
      float cycle = fmod(tSec, 2.7f);
      float scanStart = -13.5f;
      float scanEnd = 13.5f;

      if (cycle < 2.0f) {
        float s = easeInOut(cycle / 2.0f);
        e.x = baseX + lerpFloat(scanStart, scanEnd, s);
      } else {
        // reset with a brief hold
        e.x = baseX + scanEnd;
      }

      e.y = BASE_Y + 1.5f;
      e.scale = 0.98f;
      break;
    }

    case LIVE_THINKING:
      e.shape = (telemetry.warnDominant == WARN_NONE && !prewritePulseActive) ? SHAPE_STAR : e.shape;

      // lifted, focused, held pulse
      e.x = baseX + sinf(tSec * 0.9f + sidePhase) * 1.6f;
      e.y = 20.0f + sinf(tSec * 1.7f + sidePhase) * 0.7f;
      e.scale = 0.93f + 0.05f * sinf(tSec * 2.2f + sidePhase);
      e.rotation = sinf(tSec * 1.8f + sidePhase) * 0.05f;
      break;

    case LIVE_WRITING: {
      e.shape = (telemetry.warnDominant == WARN_NONE && !prewritePulseActive) ? SHAPE_CIRCLE : e.shape;

      // clear horizontal writing sweep
      float cycle = fmod(tSec, 1.6f);
      float pan = 0.0f;

      if (cycle < 1.15f) {
        float s = easeInOut(cycle / 1.15f);
        pan = lerpFloat(-7.0f, 7.0f, s);
      } else {
        float s = (cycle - 1.15f) / 0.45f;
        pan = lerpFloat(7.0f, -3.0f, s);
      }

      e.x = baseX + pan;
      e.y = BASE_Y + 0.25f * sinf(tSec * 4.0f + sidePhase);
      e.scale = 1.04f + 0.03f * sinf(tSec * 5.0f + sidePhase);
      break;
    }
  }

  // -------------------------
  // PRE-WRITE STAR PULSE
  // -------------------------
  if (prewritePulseActive) {
    e.shape = SHAPE_STAR;
    e.scale *= 1.10f;
    e.y -= 1.0f;
    e.rotation += sinf(tSec * 8.0f + sidePhase) * 0.08f;
  }

  // -------------------------
  // TIRED START
  // -------------------------
  if (telemetry.tiredStart > 0) {
    e.y += 2.0f;
    e.scale *= 0.94f;
    if (e.shape == SHAPE_CIRCLE) e.shape = SHAPE_HALF;
  }

  // -------------------------
  // WARNING OVERLAYS
  // -------------------------
  int sev = clampValue(telemetry.warnSeverity, 0, 3);

  switch (telemetry.warnDominant) {
    case WARN_LOAD:
      e.y += 0.8f * sev;
      e.scale *= (1.0f - 0.02f * sev);
      break;

    case WARN_POSITIONAL:
      e.x += sinf(tSec * (sev >= 2 ? 10.0f : 5.5f) + sidePhase) * (0.8f + 0.8f * sev);
      if (sev >= 2) e.rotation += tSec * 0.18f;
      break;

    case WARN_CONTEXT:
      e.y += 0.8f * sev;
      e.scale *= (1.0f - 0.025f * sev);
      break;

    default:
      break;
  }

  if (millis() - telemetry.lastRxMs > IDLE_TIMEOUT_MS) {
    e.shape = SHAPE_X;
    e.scale = 1.15f;
    e.rotation = 0.0f;
    e.x = baseX;
    e.y = BASE_Y;
  }

  return e;
}

void drawEye(const EyeState &e) {
  float r = 8.0f * e.scale;

  switch (e.shape) {
    case SHAPE_CIRCLE:
      drawCircleShapeFilled(e.x, e.y, r);
      break;

    case SHAPE_STAR:
      drawStarShapeFilled(e.x, e.y, r * 1.05f, e.rotation);
      break;

    case SHAPE_SPIRAL:
      drawSpiralShapeFilled(e.x, e.y, r * 1.10f, e.rotation, 1);
      break;

    case SHAPE_HALF:
      drawHalfLidShapeFilled(e.x, e.y, r * 2.3f, r * 1.9f);
      break;

    case SHAPE_BAR:
      drawBarShapeFilled(e.x, e.y, r * 2.2f, r * 1.0f);
      break;

    case SHAPE_X:
      drawXShape(e.x, e.y, r * 1.3f, e.rotation);
      break;

    case SHAPE_SLANT:
      drawSlantedEyeFilled(e.x, e.y, r * 2.8f, r * 1.6f, e.leftEye);
      break;
  }
}

void renderEyes() {
  display.clearDisplay();

  EyeState leftEye = buildEyeState(true);
  EyeState rightEye = buildEyeState(false);

  drawEye(leftEye);
  drawEye(rightEye);

  display.display();
}

// =========================
// SETUP / LOOP
// =========================
void setup() {
  Serial.begin(115200);
  delay(300);

  if (!display.begin(SSD1306_SWITCHCAPVCC, SCREEN_ADDRESS)) {
    for (;;) {}
  }

  display.clearDisplay();
  display.display();

  telemetry.lastRxMs = millis();
  previousStatus = telemetry.status;
  lastStatusChangeMs = millis();
}

void loop() {
  readSerialTelemetry();

  if (millis() - telemetry.lastRxMs > IDLE_TIMEOUT_MS) {
    telemetry.status = "idle";
    telemetry.warnLoad = 0;
    telemetry.warnPos = 0;
    telemetry.warnCtx = 0;
    telemetry.warnDominant = 0;
    telemetry.warnSeverity = 0;
    telemetry.tiredStart = 0;
    prewritePulseActive = false;
  }

  renderEyes();
  delay(FRAME_DELAY_MS);
}