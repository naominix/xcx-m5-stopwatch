import BlockType from '../../extension-support/block-type';
import ArgumentType from '../../extension-support/argument-type';
import translations from './translations.json';
import blockIcon from './block-icon.png';

/**
 * M5 StopWatch: use an M5Stack StopWatch (C152) as a tilt
 * controller for Xcratch over Bluetooth.
 *
 * Transport: Web Bluetooth only (Chrome / Edge). A Scratch Link
 * transport for Scrub on iPad can be added later following the same
 * pattern as the iRobot Root and Scratch2Maqueen extensions.
 *
 * Firmware: firmware/stopwatch_tilt/stopwatch_tilt.ino in this repo.
 * State packet (14 bytes, little-endian):
 *   [0] version, [1] flags (bit0=BtnA, bit1=BtnB),
 *   [2..3] pitch int16 (0.1 deg), [4..5] roll int16 (0.1 deg),
 *   [6] battery 0-100 (255=unknown), [7] sequence,
 *   [8..13] accel x/y/z int16 (milli-g)
 */

let formatMessage = messageData => messageData.default;

const setupTranslations = () => {
    if (!formatMessage || typeof formatMessage.setup !== 'function') return;
    const localeSetup = formatMessage.setup();
    if (localeSetup && localeSetup.translations[localeSetup.locale]) {
        Object.assign(
            localeSetup.translations[localeSetup.locale],
            translations[localeSetup.locale]
        );
    }
};

const EXTENSION_ID = 'm5StopWatch';
const SERVICE_UUID = '9f2a0001-4c1d-4b6a-9c2e-5d8f0a1b2c3d';
const STATE_UUID = '9f2a0002-4c1d-4b6a-9c2e-5d8f0a1b2c3d';
const COMMAND_UUID = '9f2a0003-4c1d-4b6a-9c2e-5d8f0a1b2c3d';

let extensionURL = 'https://naominix.github.io/xcx-m5-stopwatch/dist/m5StopWatch.mjs';

/**
 * Decode one state packet from the firmware.
 * @param {DataView} view - notification value
 * @returns {object|null} decoded state, or null for a bad packet
 */
const decodeStatePacket = view => {
    if (!view || view.byteLength < 14 || view.getUint8(0) !== 1) return null;
    const flags = view.getUint8(1);
    const battery = view.getUint8(6);
    return {
        buttonA: Boolean(flags & 0x01),
        buttonB: Boolean(flags & 0x02),
        pitch: view.getInt16(2, true) / 10,
        roll: view.getInt16(4, true) / 10,
        battery: battery === 255 ? -1 : battery,
        sequence: view.getUint8(7),
        accelX: view.getInt16(8, true) / 1000,
        accelY: view.getInt16(10, true) / 1000,
        accelZ: view.getInt16(12, true) / 1000
    };
};

const msg = (id, def) => formatMessage({
    id: `m5StopWatch.${id}`,
    default: def,
    description: `M5 StopWatch block: ${id}`
});

class ExtensionBlocks {
    static set formatMessage (formatter) {
        formatMessage = formatter;
        if (formatMessage) setupTranslations();
    }

    static get EXTENSION_NAME () {
        return msg('name', 'M5 StopWatch');
    }

    static get EXTENSION_ID () {
        return EXTENSION_ID;
    }

    static get extensionURL () {
        return extensionURL;
    }

    static set extensionURL (url) {
        extensionURL = url;
    }

    constructor (runtime) {
        this.runtime = runtime;
        if (runtime.formatMessage) {
            formatMessage = runtime.formatMessage;
        }
        this._device = null;
        this._commandChar = null;
        this._connected = false;
        this._onDisconnected = this._onDisconnected.bind(this);

        // Register as a peripheral so the editor shows the orange
        // connection (status) button for this extension, following
        // the same scan / connect / disconnect event protocol as
        // the Scratch2Maqueen and iRobot Root extensions.
        if (runtime && typeof runtime.registerPeripheralExtension === 'function') {
            runtime.registerPeripheralExtension(EXTENSION_ID, this);
        }
        this._state = {
            buttonA: false, buttonB: false,
            pitch: 0, roll: 0, battery: -1, sequence: 0,
            accelX: 0, accelY: 0, accelZ: 0
        };
    }

    getInfo () {
        setupTranslations();
        return {
            id: ExtensionBlocks.EXTENSION_ID,
            name: ExtensionBlocks.EXTENSION_NAME,
            extensionURL: ExtensionBlocks.extensionURL,
            blockIconURI: blockIcon,
            showStatusButton: true,
            blocks: [
                {opcode: 'connect', blockType: BlockType.COMMAND,
                    text: msg('connect', 'connect to StopWatch')},
                {opcode: 'disconnect', blockType: BlockType.COMMAND,
                    text: msg('disconnect', 'disconnect from StopWatch')},
                {opcode: 'isConnected', blockType: BlockType.BOOLEAN,
                    text: msg('isConnected', 'connected to StopWatch?')},
                '---',
                {opcode: 'pitch', blockType: BlockType.REPORTER,
                    text: msg('pitch', 'pitch (degrees)')},
                {opcode: 'roll', blockType: BlockType.REPORTER,
                    text: msg('roll', 'roll (degrees)')},
                {opcode: 'buttonA', blockType: BlockType.BOOLEAN,
                    text: msg('buttonA', 'button A pressed?')},
                {opcode: 'buttonB', blockType: BlockType.BOOLEAN,
                    text: msg('buttonB', 'button B pressed?')},
                '---',
                {opcode: 'calibrate', blockType: BlockType.COMMAND,
                    text: msg('calibrate', 'set current posture as level')},
                {opcode: 'vibrate', blockType: BlockType.COMMAND,
                    text: msg('vibrate', 'vibrate for [MS] ms'),
                    arguments: {MS: {type: ArgumentType.NUMBER, defaultValue: 200}}},
                {opcode: 'battery', blockType: BlockType.REPORTER,
                    text: msg('battery', 'battery (%)')},
                '---',
                {opcode: 'accelX', blockType: BlockType.REPORTER,
                    text: msg('accelX', 'acceleration X (g)')},
                {opcode: 'accelY', blockType: BlockType.REPORTER,
                    text: msg('accelY', 'acceleration Y (g)')},
                {opcode: 'accelZ', blockType: BlockType.REPORTER,
                    text: msg('accelZ', 'acceleration Z (g)')}
            ],
            menus: {}
        };
    }

    _emitPeripheralEvent (name, data) {
        if (!this.runtime || typeof this.runtime.emit !== 'function') return;
        const eventName = this.runtime.constructor && this.runtime.constructor[name];
        if (eventName) this.runtime.emit(eventName, data);
    }

    /**
     * Start scanning. Called by the editor's connection button
     * (via the runtime): pick the device in the browser chooser,
     * then let the runtime call back connect() with its id.
     */
    scan () {
        if (this._connected) return;
        if (typeof navigator === 'undefined' || !navigator.bluetooth ||
                !this.runtime || typeof this.runtime.connectPeripheral !== 'function') {
            this._emitPeripheralEvent('PERIPHERAL_REQUEST_ERROR', {
                message: 'Scratch lost connection to',
                extensionId: EXTENSION_ID
            });
            return;
        }
        navigator.bluetooth.requestDevice({
            filters: [{services: [SERVICE_UUID]}]
        }).then(device => {
            this._device = device;
            this._device.addEventListener('gattserverdisconnected', this._onDisconnected);
            this.runtime.connectPeripheral(EXTENSION_ID, device.id);
        }).catch(() => {
            this._emitPeripheralEvent('PERIPHERAL_REQUEST_ERROR', {
                message: 'Scratch lost connection to',
                extensionId: EXTENSION_ID
            });
        });
    }

    /**
     * Connect. Called by the runtime after scan() picked a device,
     * and by the connect block (which picks the device first).
     * @param {string} [id] - peripheral id chosen in scan()
     * @returns {Promise} resolves when connected
     */
    async connect (id) {
        if (this._connected) return;
        if (typeof navigator === 'undefined' || !navigator.bluetooth) {
            throw new Error('Web Bluetooth is not available in this browser');
        }
        try {
            if (!this._device) {
                this._device = await navigator.bluetooth.requestDevice({
                    filters: [{services: [SERVICE_UUID]}]
                });
                this._device.addEventListener('gattserverdisconnected', this._onDisconnected);
            }
            const server = await this._device.gatt.connect();
            const service = await server.getPrimaryService(SERVICE_UUID);
            const stateChar = await service.getCharacteristic(STATE_UUID);
            this._commandChar = await service.getCharacteristic(COMMAND_UUID);
            stateChar.addEventListener('characteristicvaluechanged', event => {
                const decoded = decodeStatePacket(event.target.value);
                if (decoded) this._state = decoded;
            });
            await stateChar.startNotifications();
            this._connected = true;
            this._emitPeripheralEvent('PERIPHERAL_CONNECTED');
        } catch (e) {
            this._connected = false;
            this._commandChar = null;
            this._emitPeripheralEvent('PERIPHERAL_REQUEST_ERROR', {
                message: 'Scratch lost connection to',
                extensionId: EXTENSION_ID
            });
            if (!id) throw e;
        }
    }

    disconnect () {
        const wasConnected = this._connected;
        this._connected = false;
        this._commandChar = null;
        this._state.buttonA = false;
        this._state.buttonB = false;
        if (this._device && this._device.gatt && this._device.gatt.connected) {
            this._device.gatt.disconnect();
        }
        if (wasConnected) {
            this._emitPeripheralEvent('PERIPHERAL_DISCONNECTED');
        }
    }

    _onDisconnected () {
        if (!this._connected) return;
        this._connected = false;
        this._commandChar = null;
        this._state.buttonA = false;
        this._state.buttonB = false;
        this._emitPeripheralEvent('PERIPHERAL_CONNECTION_LOST_ERROR', {
            message: 'Scratch lost connection to',
            extensionId: EXTENSION_ID
        });
    }

    isConnected () { return this._connected; }
    pitch () { return this._state.pitch; }
    roll () { return this._state.roll; }
    buttonA () { return this._connected && this._state.buttonA; }
    buttonB () { return this._connected && this._state.buttonB; }
    battery () { return this._state.battery; }
    accelX () { return this._state.accelX; }
    accelY () { return this._state.accelY; }
    accelZ () { return this._state.accelZ; }

    async _sendCommand (bytes) {
        if (!this._connected || !this._commandChar) return;
        await this._commandChar.writeValueWithoutResponse(new Uint8Array(bytes));
    }

    calibrate () {
        return this._sendCommand([0x02]);
    }

    vibrate (args) {
        const ms = Math.max(0, Math.min(3000, Math.round(Number(args.MS) || 0)));
        return this._sendCommand([0x01, ms & 0xFF, (ms >> 8) & 0xFF, 200]);
    }
}

export {ExtensionBlocks as default, ExtensionBlocks as blockClass, decodeStatePacket};
