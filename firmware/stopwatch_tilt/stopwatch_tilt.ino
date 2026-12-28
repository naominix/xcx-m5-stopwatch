// M5Stack StopWatch tilt controller firmware (prototype v0.1)
//
// Board: M5StopWatch (M5Stack board package >= 3.3.7)
// Libraries: M5Unified 0.2.19 + M5GFX 0.2.26 (verified on device
// 2026-12-14: the 0.3.1 pair makes the panel light up only after
// a long delay, so the title screen is missed; 0.2.19/0.2.26
// displays immediately like the factory demo)
//
// BLE GATT service (custom):
//   Service        9f2a0001-4c1d-4b6a-9c2e-5d8f0a1b2c3d
//   State (notify) 9f2a0002-4c1d-4b6a-9c2e-5d8f0a1b2c3d
//   Command (write)9f2a0003-4c1d-4b6a-9c2e-5d8f0a1b2c3d
//
// State packet (18 bytes, little-endian):
//   [0]    version (=1)
//   [1]    flags: bit0=BtnA, bit1=BtnB, bit2=touching
//   [2..3] pitch, int16, 0.1 degree units (after zero calibration)
//   [4..5] roll,  int16, 0.1 degree units (after zero calibration)
//   [6]    battery level 0-100 (255 = unknown)
//   [7]    sequence counter
//   [8..9]   accel x, int16, milli-g
//   [10..11] accel y, int16, milli-g
//   [12..13] accel z, int16, milli-g
//   [14..15] touch x, int16, pixels (0 when not touching)
//   [16..17] touch y, int16, pixels (0 when not touching)
//
// Command packet:
//   [0x01, durationMs lo, durationMs hi, strength]  vibrate
//   [0x02]                                          calibrate zero point
//
// Buttons on the device:
//   BtnA: hold-to-enable switch (reported in flags; Scratch decides)
//   BtnB: press to set the current posture as the zero point
//
// NOTE: the pitch/roll axis signs are provisional. The raw accel
// values are shown on screen and sent over BLE so the axis mapping
// can be confirmed on the real device and fixed in one place
// (computePitchRoll below).

#include <M5Unified.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <math.h>

static const char *SERVICE_UUID = "9f2a0001-4c1d-4b6a-9c2e-5d8f0a1b2c3d";
static const char *STATE_UUID   = "9f2a0002-4c1d-4b6a-9c2e-5d8f0a1b2c3d";
static const char *COMMAND_UUID = "9f2a0003-4c1d-4b6a-9c2e-5d8f0a1b2c3d";

static BLECharacteristic *stateChar = nullptr;
static volatile bool bleConnected = false;
static volatile bool calibrateRequested = false;
static volatile uint32_t vibrateUntilMs = 0;
static volatile uint8_t vibrateStrength = 0;

static float pitchDeg = 0.0f;
static float rollDeg = 0.0f;
static float pitchZero = 0.0f;
static float rollZero = 0.0f;
static float accelX = 0.0f, accelY = 0.0f, accelZ = 0.0f;
static uint8_t seq = 0;
static bool touchActive = false;
static int16_t touchPointX = 0;
static int16_t touchPointY = 0;

class ServerCallbacks : public BLEServerCallbacks {
    void onConnect(BLEServer *server) override {
        bleConnected = true;
    }
    void onDisconnect(BLEServer *server) override {
        bleConnected = false;
        BLEDevice::startAdvertising();
    }
};

class CommandCallbacks : public BLECharacteristicCallbacks {
    void onWrite(BLECharacteristic *characteristic) override {
        String value = characteristic->getValue();
        if (value.length() < 1) return;
        const uint8_t cmd = static_cast<uint8_t>(value[0]);
        if (cmd == 0x01 && value.length() >= 4) {
            uint16_t durationMs = static_cast<uint8_t>(value[1]) |
                                  (static_cast<uint16_t>(static_cast<uint8_t>(value[2])) << 8);
            if (durationMs > 3000) durationMs = 3000;
            vibrateStrength = static_cast<uint8_t>(value[3]);
            vibrateUntilMs = millis() + durationMs;
        } else if (cmd == 0x02) {
            calibrateRequested = true;
        }
    }
};

// Provisional axis mapping. Confirm with the on-screen raw accel
// values: lay the watch face-up on a desk, then tilt each edge up
// and check which accel component changes and in which direction.
static void computePitchRoll(float ax, float ay, float az,
                             float &pitch, float &roll) {
    const float rad2deg = 180.0f / PI;
    pitch = atan2f(-ax, sqrtf(ay * ay + az * az)) * rad2deg;
    roll = atan2f(-ay, az) * rad2deg;  // sign confirmed on device 2026-12-13: right edge up = positive
}

static void putInt16(uint8_t *buf, int offset, int16_t v) {
    buf[offset] = static_cast<uint8_t>(v & 0xFF);
    buf[offset + 1] = static_cast<uint8_t>((v >> 8) & 0xFF);
}

static int16_t clampInt16(long v) {
    if (v > 32767) return 32767;
    if (v < -32768) return -32768;
    return static_cast<int16_t>(v);
}

static void sendState() {
    if (!bleConnected || stateChar == nullptr) return;
    uint8_t packet[18];
    packet[0] = 1;
    // Touch state is cached in loop(); reading it here would add
    // work that only happens while connected.
    const bool touching = touchActive;
    const int16_t touchX = touchPointX;
    const int16_t touchY = touchPointY;
    packet[1] = (M5.BtnA.isPressed() ? 0x01 : 0x00) |
                (M5.BtnB.isPressed() ? 0x02 : 0x00) |
                (touching ? 0x04 : 0x00);
    putInt16(packet, 2, clampInt16(lroundf((pitchDeg - pitchZero) * 10.0f)));
    putInt16(packet, 4, clampInt16(lroundf((rollDeg - rollZero) * 10.0f)));
    // getBatteryLevel() is an I2C transaction to the PMIC; doing
    // it on every 20 Hz notify steals frame time once BLE is up.
    static int32_t battery = -1;
    static uint32_t lastBatteryMs = 0;
    if (battery < 0 || millis() - lastBatteryMs >= 2000) {
        lastBatteryMs = millis();
        battery = M5.Power.getBatteryLevel();
    }
    packet[6] = (battery >= 0 && battery <= 100) ? static_cast<uint8_t>(battery) : 255;
    packet[7] = seq++;
    putInt16(packet, 8, clampInt16(lroundf(accelX * 1000.0f)));
    putInt16(packet, 10, clampInt16(lroundf(accelY * 1000.0f)));
    putInt16(packet, 12, clampInt16(lroundf(accelZ * 1000.0f)));
    putInt16(packet, 14, touchX);
    putInt16(packet, 16, touchY);
    stateChar->setValue(packet, sizeof(packet));
    stateChar->notify();
}

static float dotSmoothX = 0.0f;
static float dotSmoothY = 0.0f;
static bool dotSmoothInit = false;
static uint32_t frameCount = 0;

static int prevDotX = -1;
static int prevDotY = -1;
static bool backgroundDrawn = false;

static void drawGuides(auto &d, int cx, int cy) {
    d.drawCircle(cx, cy, 200, TFT_DARKGREY);
    d.drawCircle(cx, cy, 100, TFT_DARKGREY);
    d.drawFastHLine(cx - 200, cy, 400, TFT_DARKGREY);
    d.drawFastVLine(cx, cy - 200, 400, TFT_DARKGREY);
}

static void drawScreen() {
    // Measured 19.2 fps with a full-frame 468x468 canvas push
    // (same with BLE on or off): the full-frame QSPI transfer is
    // the bottleneck, not BLE. So go back to direct drawing, but
    // only the small dot area each frame (tiny transfers), with
    // the guide lines repaired inside that area via clipping.
    // Text updates at 5 Hz. The I2C spam fixes (vibration /
    // battery) stay in, they were part of the earlier jerkiness.
    auto &d = M5.Display;
    const int cx = d.width() / 2;
    const int cy = d.height() / 2;
    frameCount++;

    if (!backgroundDrawn) {
        d.fillScreen(TFT_BLACK);
        drawGuides(d, cx, cy);
        d.setTextDatum(middle_center);
        d.setFont(&fonts::FreeMono9pt7b);
        d.setTextColor(TFT_WHITE, TFT_BLACK);
        d.drawString("A: hold  B: zero", cx, 420);
        backgroundDrawn = true;
        prevDotX = -1;
    }

    float px = constrain((rollDeg - rollZero) * 4.0f, -190.0f, 190.0f);
    float py = constrain(-(pitchDeg - pitchZero) * 4.0f, -190.0f, 190.0f);
    if (!dotSmoothInit) {
        dotSmoothX = px;
        dotSmoothY = py;
        dotSmoothInit = true;
    }
    dotSmoothX += 0.45f * (px - dotSmoothX);
    dotSmoothY += 0.45f * (py - dotSmoothY);
    int dotX = cx + static_cast<int>(dotSmoothX);
    int dotY = cy + static_cast<int>(dotSmoothY);

    // Skip redraws for sub-pixel jitter: every QSPI transfer
    // contends with BLE, and redrawing on IMU noise alone made
    // the screen crawl to a near-freeze while connected
    // (2026-12-28; loop and BLE stayed alive).
    if (prevDotX >= 0 && abs(dotX - prevDotX) < 3 && abs(dotY - prevDotY) < 3) {
        dotX = prevDotX;
        dotY = prevDotY;
    }
    if (prevDotX >= 0 && (prevDotX != dotX || prevDotY != dotY)) {
        // Erase old dot and repair guides, clipped to its box.
        d.setClipRect(prevDotX - 20, prevDotY - 20, 40, 40);
        d.fillCircle(prevDotX, prevDotY, 19, TFT_BLACK);
        drawGuides(d, cx, cy);
        d.clearClipRect();
    }
    uint16_t dotColor = M5.BtnA.isPressed() ? TFT_GREEN : TFT_ORANGE;
    static uint16_t prevDotColor = 0;
    if (prevDotX < 0 || dotX != prevDotX || dotY != prevDotY || dotColor != prevDotColor) {
        d.fillCircle(dotX, dotY, 18, dotColor);
        prevDotColor = dotColor;
    }
    prevDotX = dotX;
    prevDotY = dotY;

    static uint32_t lastTextMs = 0;
    static int lastBle = -1;
    if (millis() - lastTextMs >= 200 || (bleConnected ? 1 : 0) != lastBle) {
        lastTextMs = millis();
        lastBle = bleConnected ? 1 : 0;
        d.setTextDatum(middle_center);
        d.setFont(&fonts::FreeMonoBold12pt7b);
        d.setTextColor(TFT_WHITE, TFT_BLACK);
        d.drawString(bleConnected ? "BLE: connected" : "BLE: waiting   ", cx, 52);
        char line[48];
        snprintf(line, sizeof(line), "P %+6.1f  R %+6.1f",
                 pitchDeg - pitchZero, rollDeg - rollZero);
        d.drawString(line, cx, cy + 150);
        snprintf(line, sizeof(line), "ax %+0.2f ay %+0.2f az %+0.2f",
                 accelX, accelY, accelZ);
        d.setFont(&fonts::FreeMono9pt7b);
        d.drawString(line, cx, cy + 185);
    }
}

static void drawTitle() {
    auto &d = M5.Display;
    d.fillScreen(TFT_BLACK);
    d.drawCircle(d.width() / 2, d.height() / 2, 210, TFT_DARKGREY);
    d.setTextDatum(middle_center);
    d.setFont(&fonts::FreeMonoBold18pt7b);
    d.setTextColor(TFT_WHITE, TFT_BLACK);
    d.drawString("StopWatch", d.width() / 2, d.height() / 2 - 40);
    d.drawString("Tilt", d.width() / 2, d.height() / 2 + 10);
    d.setFont(&fonts::FreeMono9pt7b);
    d.setTextColor(TFT_ORANGE, TFT_BLACK);
    d.drawString("Root Controller", d.width() / 2, d.height() / 2 + 70);
}

void setup() {
    auto cfg = M5.config();
    M5.begin(cfg);
    Serial.begin(115200);
    delay(300);
    Serial.printf("board=%d display=%dx%d brightness=%d\n",
                  static_cast<int>(M5.getBoard()),
                  M5.Display.width(), M5.Display.height(),
                  M5.Display.getBrightness());
    M5.Display.wakeup();
    M5.Display.setBrightness(127);
    // Title screen. With M5Unified 0.2.19 / M5GFX 0.2.26 the
    // panel lights immediately; redraw a few times anyway as a
    // cheap safeguard, total about 1.2 s.
    for (int i = 0; i < 8; i++) {
        M5.Display.wakeup();
        M5.Display.setBrightness(127);
        drawTitle();
        delay(150);
    }

    BLEDevice::init("M5StopWatch-Tilt");
    BLEServer *server = BLEDevice::createServer();
    server->setCallbacks(new ServerCallbacks());
    BLEService *service = server->createService(SERVICE_UUID);

    stateChar = service->createCharacteristic(
        STATE_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY);
    stateChar->addDescriptor(new BLE2902());

    BLECharacteristic *commandChar = service->createCharacteristic(
        COMMAND_UUID, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
    commandChar->setCallbacks(new CommandCallbacks());

    service->start();
    BLEAdvertising *advertising = BLEDevice::getAdvertising();
    advertising->addServiceUUID(SERVICE_UUID);
    advertising->setScanResponse(true);
    BLEDevice::startAdvertising();

    drawScreen();
}

void loop() {
    // M5.update() polls the CST820B touch controller over I2C.
    // Calling it every loop iteration (~1 kHz) was fine until the
    // first touch, after which the controller keeps reporting and
    // the I2C polling starved the display (screen crawled while
    // loop/BLE stayed alive, 2026-12-28). 50 Hz is plenty for
    // buttons, IMU and touch alike.
    static uint32_t lastUpdateMs = 0;
    const bool doUpdate = millis() - lastUpdateMs >= 20;
    if (doUpdate) {
        lastUpdateMs = millis();
        M5.update();

        // Cache the first touch point (CST820B via M5Unified).
        touchActive = false;
        touchPointX = 0;
        touchPointY = 0;
        if (M5.Touch.getCount() > 0) {
            auto detail = M5.Touch.getDetail(0);
            if (detail.isPressed()) {
                touchActive = true;
                touchPointX = static_cast<int16_t>(detail.x);
                touchPointY = static_cast<int16_t>(detail.y);
            }
        }
    }

    if (doUpdate && M5.Imu.update()) {
        auto data = M5.Imu.getImuData();
        // Light smoothing so the dot and the motor command stay calm.
        const float alpha = 0.5f;
        accelX += alpha * (data.accel.x - accelX);
        accelY += alpha * (data.accel.y - accelY);
        accelZ += alpha * (data.accel.z - accelZ);
        computePitchRoll(accelX, accelY, accelZ, pitchDeg, rollDeg);
    }

    if ((doUpdate && M5.BtnB.wasPressed()) || calibrateRequested) {
        calibrateRequested = false;
        pitchZero = pitchDeg;
        rollZero = rollDeg;
        vibrateStrength = 160;
        vibrateUntilMs = millis() + 120;
    }

    {
        static int lastVibration = -1;
        int level = (millis() < vibrateUntilMs) ? vibrateStrength : 0;
        if (level != lastVibration) {
            lastVibration = level;
            M5.Power.setVibration(static_cast<uint8_t>(level));
        }
    }

    static uint32_t lastNotifyMs = 0;
    if (millis() - lastNotifyMs >= 100) {  // 10 Hz: 20 Hz notify
        // backpressured the loop via Scratch Link on iPad and the
        // screen turned jerky after a while (2026-12-28)
        lastNotifyMs = millis();
        sendState();
    }

    static uint32_t lastDrawMs = 0;
    if (millis() - lastDrawMs >= 50) {  // 20 fps is plenty for the dot
        lastDrawMs = millis();
        drawScreen();
    }

    static uint32_t lastLogMs = 0;
    static uint32_t lastFrameCount = 0;
    if (millis() - lastLogMs >= 2000) {
        uint32_t now = millis();
        float fps = (frameCount - lastFrameCount) * 1000.0f /
                    static_cast<float>(now - lastLogMs);
        lastLogMs = now;
        lastFrameCount = frameCount;
        Serial.printf("fps %.1f P %+6.1f R %+6.1f BLE=%d\n", fps,
                      pitchDeg - pitchZero, rollDeg - rollZero,
                      bleConnected ? 1 : 0);
    }

    delay(1);
}
