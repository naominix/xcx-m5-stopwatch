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

    test("rejects a bad packet", () => {
        expect(decodeStatePacket(new DataView(new ArrayBuffer(4)))).toBeNull();
    });
});
