import {blockClass, decodeStatePacket} from "../../src/vm/extensions/block/index.js";

describe("blockClass", () => {
    const runtime = {formatMessage: msg => msg.default};

    test("should create an instance of blockClass", () => {
        expect(new blockClass(runtime)).toBeInstanceOf(blockClass);
    });

    test("getInfo lists the tilt blocks", () => {
        const info = new blockClass(runtime).getInfo();
        const opcodes = info.blocks.filter(b => b !== "---").map(b => b.opcode);
        expect(opcodes).toContain("connect");
        expect(opcodes).toContain("pitch");
        expect(opcodes).toContain("roll");
        expect(opcodes).toContain("vibrate");
    });
});

describe("decodeStatePacket", () => {
    test("decodes a firmware state packet", () => {
        const buf = new ArrayBuffer(14);
        const v = new DataView(buf);
        v.setUint8(0, 1);
        v.setUint8(1, 0x01);
        v.setInt16(2, -123, true);
        v.setInt16(4, 456, true);
        v.setUint8(6, 87);
        v.setUint8(7, 42);
        v.setInt16(8, 10, true);
        v.setInt16(10, -20, true);
        v.setInt16(12, 1000, true);
        const s = decodeStatePacket(v);
        expect(s.buttonA).toBe(true);
        expect(s.buttonB).toBe(false);
        expect(s.pitch).toBeCloseTo(-12.3);
        expect(s.roll).toBeCloseTo(45.6);
        expect(s.battery).toBe(87);
        expect(s.accelZ).toBeCloseTo(1.0);
    });

    test("decodes touch fields from an 18-byte packet", () => {
        const buf = new ArrayBuffer(18);
        const v = new DataView(buf);
        v.setUint8(0, 1);
        v.setUint8(1, 0x04);
        v.setInt16(14, 234, true);
        v.setInt16(16, 123, true);
        const s = decodeStatePacket(v);
        expect(s.touching).toBe(true);
        expect(s.touchX).toBe(234);
        expect(s.touchY).toBe(123);
    });

    test("rejects a bad packet", () => {
        expect(decodeStatePacket(new DataView(new ArrayBuffer(4)))).toBeNull();
    });
});

describe("connection (status) button", () => {
    test("registers as a peripheral and shows the status button", () => {
        const runtime = {
            formatMessage: msg => msg.default,
            registerPeripheralExtension: jest.fn()
        };
        const block = new blockClass(runtime);
        expect(runtime.registerPeripheralExtension)
            .toHaveBeenCalledWith("m5StopWatch", block);
        expect(block.getInfo().showStatusButton).toBe(true);
    });

    test("scan picks a device and asks the runtime to connect", async () => {
        const runtime = {
            formatMessage: msg => msg.default,
            registerPeripheralExtension: jest.fn(),
            connectPeripheral: jest.fn()
        };
        const device = {id: "dev1", addEventListener: jest.fn()};
        global.navigator = {bluetooth: {
            requestDevice: jest.fn().mockResolvedValue(device)
        }};
        const block = new blockClass(runtime);
        block.scan();
        await Promise.resolve();
        await Promise.resolve();
        expect(global.navigator.bluetooth.requestDevice).toHaveBeenCalled();
        expect(runtime.connectPeripheral).toHaveBeenCalledWith("m5StopWatch", "dev1");
        delete global.navigator;
    });
});

describe("Scratch Link transport (Scrub)", () => {
    test("scan without Web Bluetooth opens a Scratch Link session and connects", async () => {
        const sent = [];
        let handleMessage = null;
        let onOpen = null;
        const socket = {
            setOnOpen: fn => { onOpen = fn; },
            setOnClose: () => {},
            setOnError: () => {},
            setHandleMessage: fn => { handleMessage = fn; },
            open: () => onOpen(),
            isOpen: () => true,
            close: () => {},
            sendMessage: json => {
                sent.push(json);
                if (json.method === "discover") {
                    handleMessage({jsonrpc: "2.0", id: json.id, result: null});
                    handleMessage({jsonrpc: "2.0", method: "didDiscoverPeripheral",
                        params: {peripheralId: "p1", name: "M5StopWatch-Tilt"}});
                } else if (json.method === "connect" || json.method === "startNotifications" ||
                        json.method === "write") {
                    handleMessage({jsonrpc: "2.0", id: json.id, result: null});
                }
            }
        };
        function Runtime() {}
        Runtime.PERIPHERAL_LIST_UPDATE = "PERIPHERAL_LIST_UPDATE";
        Runtime.PERIPHERAL_CONNECTED = "PERIPHERAL_CONNECTED";
        Runtime.PERIPHERAL_DISCONNECTED = "PERIPHERAL_DISCONNECTED";
        const runtime = new Runtime();
        runtime.formatMessage = msg => msg.default;
        runtime.registerPeripheralExtension = jest.fn();
        runtime.emit = jest.fn();
        runtime.getScratchLinkSocket = jest.fn(() => socket);
        delete global.navigator;

        const block = new blockClass(runtime);
        block.scan();
        expect(runtime.getScratchLinkSocket).toHaveBeenCalledWith("BLE");
        expect(sent[0].method).toBe("discover");
        expect(sent[0].params.filters[0].services[0])
            .toBe("9f2a0001-4c1d-4b6a-9c2e-5d8f0a1b2c3d");
        expect(runtime.emit).toHaveBeenCalledWith("PERIPHERAL_LIST_UPDATE", expect.anything());

        await block.connect("p1");
        await Promise.resolve();
        expect(block.isConnected()).toBe(true);
        const methods = sent.map(m => m.method);
        expect(methods).toContain("startNotifications");

        // A state notification updates the reporters.
        const packet = Buffer.from([1, 1, 0x85, 0xFF, 0xC4, 0x01, 87, 42,
            10, 0, 0xEC, 0xFF, 0xE8, 0x03]);
        handleMessage({jsonrpc: "2.0", method: "characteristicDidChange",
            params: {message: packet.toString("base64")}});
        expect(block.pitch()).toBeCloseTo(-12.3);
        expect(block.buttonA()).toBe(true);

        await block.vibrate({MS: 200});
        const write = sent.find(m => m.method === "write");
        expect(write.params.characteristicId)
            .toBe("9f2a0003-4c1d-4b6a-9c2e-5d8f0a1b2c3d");
        expect(Buffer.from(write.params.message, "base64"))
            .toEqual(Buffer.from([0x01, 200, 0, 200]));

        block.disconnect();
        expect(block.isConnected()).toBe(false);
    });
});
