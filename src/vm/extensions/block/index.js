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
 * State packet (18 bytes, little-endian; older 14-byte packets
 * without touch fields are also accepted):
 *   [0] version, [1] flags (bit0=BtnA, bit1=BtnB, bit2=touching),
 *   [2..3] pitch int16 (0.1 deg), [4..5] roll int16 (0.1 deg),
 *   [6] battery 0-100 (255=unknown), [7] sequence,
 *   [8..13] accel x/y/z int16 (milli-g),
 *   [14..15] touch x int16 (pixels), [16..17] touch y int16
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
 * @param {DataView|Uint8Array} input - notification value (Web
 * Bluetooth gives a DataView, Scratch Link gives bytes)
 * @returns {object|null} decoded state, or null for a bad packet
 */
const decodeStatePacket = input => {
    const view = input instanceof Uint8Array ?
        new DataView(input.buffer, input.byteOffset, input.byteLength) : input;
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
        accelZ: view.getInt16(12, true) / 1000,
        touching: Boolean(flags & 0x04),
        touchX: view.byteLength >= 18 ? view.getInt16(14, true) : 0,
        touchY: view.byteLength >= 18 ? view.getInt16(16, true) : 0
    };
};

const msg = (id, def) => formatMessage({
    id: `m5StopWatch.${id}`,
    default: def,
    description: `M5 StopWatch block: ${id}`
});

/**
 * Encode bytes as a base64 string with the browser-native
 * functions. (The vm's Base64Util relies on an npm package whose
 * browser build performs an unguarded Node Buffer check, which
 * breaks outside Chrome.)
 * @param {Uint8Array} bytes - the bytes to encode.
 * @returns {string} - the base64 string.
 */
const bytesToBase64 = bytes => {
    let binary = '';
    for (const value of bytes) binary += String.fromCharCode(value);
    return btoa(binary);
};

/**
 * Decode a base64 string into bytes.
 * @param {string} base64 - the base64 string.
 * @returns {Uint8Array} - the decoded bytes.
 */
const base64ToBytes = base64 => {
    const binary = atob(base64);
    return Uint8Array.from(binary, value => value.charCodeAt(0));
};

/**
 * @param {object} [navigatorObject] - the navigator to inspect.
 * @returns {boolean} - whether Web Bluetooth device picking is available.
 */
const supportsWebBluetooth = (navigatorObject = typeof navigator === 'undefined' ? null : navigator) =>
    Boolean(navigatorObject && navigatorObject.bluetooth &&
        typeof navigatorObject.bluetooth.requestDevice === 'function');

/**
 * @param {*} candidate - the value to test.
 * @returns {boolean} - whether the candidate is a Scratch Link socket
 * class that reports compatibility with the Safari helper protocol.
 */
const isScratchLinkSocketClass = candidate => Boolean(candidate &&
    typeof candidate === 'function' &&
    typeof candidate.isSafariHelperCompatible === 'function' &&
    candidate.isSafariHelperCompatible());

/**
 * Find the socket class injected by Scrub (ScratchLinkKit), if any.
 * Scrub publishes it as Scratch.ScratchLinkSafariSocket or as the
 * global ScratchLinkKit.Socket.
 * @param {object} [scope] - the global scope to inspect.
 * @returns {Function|null} - the socket class, or null when absent.
 */
const getScrubSocketClass = (scope = typeof self === 'undefined' ? null : self) => {
    const publishedSocket = scope && scope.Scratch && scope.Scratch.ScratchLinkSafariSocket;
    if (isScratchLinkSocketClass(publishedSocket)) return publishedSocket;
    try {
        // eslint-disable-next-line no-undef
        const injectedSocket = typeof ScratchLinkKit === 'undefined' ? null : ScratchLinkKit.Socket;
        return isScratchLinkSocketClass(injectedSocket) ? injectedSocket : null;
    } catch (e) {
        return null;
    }
};

/**
 * How long to wait for Scrub's BLE session to acknowledge a
 * discover request before retrying it (mirrors the Root extension).
 * @type {number}
 */
const SCRUB_DISCOVERY_ACK_TIMEOUT_MS = 1000;

/**
 * How many times to retry the discover request in Scrub.
 * @type {number}
 */
const SCRUB_DISCOVERY_ACK_ATTEMPTS = 30;

/**
 * A Scratch Link BLE session: a compact re-implementation of the
 * vm's io/ble.js and its JSON-RPC layer, which a standalone
 * extension module cannot import. It talks to a Scratch Link
 * socket obtained from the runtime, or to the socket class Scrub
 * injects (ScratchLinkKit), and drives the editor's connection UI
 * through the same runtime events as the vm's own BLE class.
 */
class ScratchLinkSession {

    /**
     * @param {Runtime} runtime - the runtime (or an isolated facade
     * exposing constructor / emit / getScratchLinkSocket when the
     * socket comes from Scrub).
     * @param {object} handlers - session callbacks.
     * @param {Function} handlers.onConnected - called once the peripheral is connected.
     * @param {Function} handlers.onMessage - called with the base64 message of each notification.
     * @param {Function} handlers.onReset - called when the connection is lost.
     * @param {boolean} handlers.scrubRetry - retry discover until Scrub's session acknowledges it.
     */
    constructor (runtime, handlers) {
        this._runtime = runtime;
        this._extensionId = EXTENSION_ID;
        this._peripheralOptions = {filters: [{services: [SERVICE_UUID]}]};
        this._onConnected = handlers.onConnected;
        this._onMessage = handlers.onMessage;
        this._onReset = handlers.onReset;
        this._scrubRetry = handlers.scrubRetry;

        this._requestID = 0;
        this._openRequests = {};
        this._availablePeripherals = {};
        this._connected = false;
        this._discoverTimeoutID = null;
        this._scrubDiscoveryAckTimer = null;
        this._scrubDiscoveryAttempt = 0;

        this._socket = runtime.getScratchLinkSocket('BLE');
        this._socket.setOnOpen(() => this.requestPeripheral());
        this._socket.setOnClose(() => this._handleDisconnectError());
        this._socket.setOnError(() => this._handleRequestError());
        this._socket.setHandleMessage(json => this._handleMessage(json));
        this._socket.open();
    }

    _emit (name, data) {
        const eventName = this._runtime.constructor && this._runtime.constructor[name];
        if (eventName) this._runtime.emit(eventName, data);
    }

    _sendMessage (json) {
        this._socket.sendMessage(json);
    }

    _sendRequest (method, params, id) {
        const request = {jsonrpc: '2.0', method: method, params: params};
        if (id !== null && typeof id !== 'undefined') request.id = id;
        this._sendMessage(request);
    }

    sendRemoteRequest (method, params) {
        const requestID = this._requestID++;
        const promise = new Promise((resolve, reject) => {
            this._openRequests[requestID] = {resolve: resolve, reject: reject};
        });
        this._sendRequest(method, params, requestID);
        return promise;
    }

    _handleMessage (json) {
        if (json.jsonrpc !== '2.0') return;
        if (Object.prototype.hasOwnProperty.call(json, 'method')) {
            const rawResult = this._didReceiveCall(json.method, json.params);
            if (json.id !== null && typeof json.id !== 'undefined') {
                Promise.resolve(rawResult).then(
                    result => this._sendResponse(json.id, result),
                    error => this._sendResponse(json.id, null, error));
            }
        } else {
            const openRequest = this._openRequests[json.id];
            delete this._openRequests[json.id];
            if (openRequest) {
                if (json.error) openRequest.reject(json.error);
                else openRequest.resolve(json.result);
            }
        }
    }

    _sendResponse (id, result, error) {
        const response = {jsonrpc: '2.0', id: id};
        if (error) response.error = error;
        else response.result = result || null;
        this._sendMessage(response);
    }

    _didReceiveCall (method, params) {
        switch (method) {
        case 'didDiscoverPeripheral':
            this._availablePeripherals[params.peripheralId] = params;
            this._emit('PERIPHERAL_LIST_UPDATE', this._availablePeripherals);
            if (this._discoverTimeoutID) {
                clearTimeout(this._discoverTimeoutID);
                this._discoverTimeoutID = null;
            }
            break;
        case 'userDidPickPeripheral':
            this._availablePeripherals[params.peripheralId] = params;
            this._emit('USER_PICKED_PERIPHERAL', this._availablePeripherals);
            if (this._discoverTimeoutID) {
                clearTimeout(this._discoverTimeoutID);
                this._discoverTimeoutID = null;
            }
            break;
        case 'userDidNotPickPeripheral':
            this._emit('PERIPHERAL_SCAN_TIMEOUT');
            if (this._discoverTimeoutID) {
                clearTimeout(this._discoverTimeoutID);
                this._discoverTimeoutID = null;
            }
            break;
        case 'characteristicDidChange':
            if (this._onMessage) this._onMessage(params.message);
            break;
        case 'ping':
            return 42;
        }
        return null;
    }

    requestPeripheral () {
        this._availablePeripherals = {};
        if (this._discoverTimeoutID) {
            clearTimeout(this._discoverTimeoutID);
            this._discoverTimeoutID = null;
        }
        if (this._scrubRetry) {
            this._scrubDiscoveryAttempt = 0;
            this._requestPeripheralWhenScrubIsReady();
            return;
        }
        this._discoverTimeoutID = setTimeout(() => this._handleDiscoverTimeout(), 15000);
        this.sendRemoteRequest('discover', this._peripheralOptions)
            .catch(() => this._handleRequestError());
    }

    _requestPeripheralWhenScrubIsReady () {
        const requestId = this._requestID;
        const request = this.sendRemoteRequest('discover', this._peripheralOptions);
        const attempt = this._scrubDiscoveryAttempt++;
        this._scrubDiscoveryAckTimer = setTimeout(() => {
            if (!this._openRequests[requestId]) return;
            delete this._openRequests[requestId];
            if (attempt + 1 < SCRUB_DISCOVERY_ACK_ATTEMPTS) {
                this._requestPeripheralWhenScrubIsReady();
            } else {
                this._handleRequestError(new Error('Scrub BLE session did not become ready'));
                this._handleDiscoverTimeout();
            }
        }, SCRUB_DISCOVERY_ACK_TIMEOUT_MS);
        request.then(() => {
            clearTimeout(this._scrubDiscoveryAckTimer);
            this._scrubDiscoveryAckTimer = null;
            this._discoverTimeoutID = setTimeout(() => this._handleDiscoverTimeout(), 15000);
        }).catch(() => {
            clearTimeout(this._scrubDiscoveryAckTimer);
            this._scrubDiscoveryAckTimer = null;
        });
    }

    connectPeripheral (id) {
        return this.sendRemoteRequest('connect', {peripheralId: id}).then(() => {
            this._connected = true;
            if (this._onConnected) this._onConnected();
            this._emit('PERIPHERAL_CONNECTED');
        }).catch(() => this._handleRequestError());
    }

    startNotifications () {
        return this.sendRemoteRequest('startNotifications', {
            serviceId: SERVICE_UUID,
            characteristicId: STATE_UUID
        }).catch(e => this._handleDisconnectError(e));
    }

    write (messageBase64) {
        return this.sendRemoteRequest('write', {
            serviceId: SERVICE_UUID,
            characteristicId: COMMAND_UUID,
            message: messageBase64,
            encoding: 'base64',
            withResponse: false
        }).catch(e => this._handleDisconnectError(e));
    }

    disconnect () {
        this._connected = false;
        if (this._socket.isOpen()) this._socket.close();
        if (this._discoverTimeoutID) {
            clearTimeout(this._discoverTimeoutID);
            this._discoverTimeoutID = null;
        }
        if (this._scrubDiscoveryAckTimer) {
            clearTimeout(this._scrubDiscoveryAckTimer);
            this._scrubDiscoveryAckTimer = null;
        }
        this._emit('PERIPHERAL_DISCONNECTED');
    }

    isConnected () {
        return this._connected;
    }

    _handleDisconnectError () {
        if (!this._connected) return;
        this.disconnect();
        if (this._onReset) this._onReset();
        this._emit('PERIPHERAL_CONNECTION_LOST_ERROR', {
            message: 'Scratch lost connection to',
            extensionId: this._extensionId
        });
    }

    _handleRequestError () {
        this._emit('PERIPHERAL_REQUEST_ERROR', {
            message: 'Scratch lost connection to',
            extensionId: this._extensionId
        });
    }

    _handleDiscoverTimeout () {
        if (this._discoverTimeoutID) {
            clearTimeout(this._discoverTimeoutID);
            this._discoverTimeoutID = null;
        }
        this._emit('PERIPHERAL_SCAN_TIMEOUT');
    }
}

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
        this._session = null;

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
            accelX: 0, accelY: 0, accelZ: 0,
            touching: false, touchX: 0, touchY: 0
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
                {opcode: 'touching', blockType: BlockType.BOOLEAN,
                    text: msg('touching', 'screen touched?')},
                {opcode: 'touchX', blockType: BlockType.REPORTER,
                    text: msg('touchX', 'touch X')},
                {opcode: 'touchY', blockType: BlockType.REPORTER,
                    text: msg('touchY', 'touch Y')},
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
        if (supportsWebBluetooth()) {
            this._scanWebBluetooth();
            return;
        }
        this._scanScratchLink();
    }

    _scanWebBluetooth () {
        if (!this.runtime || typeof this.runtime.connectPeripheral !== 'function') {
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
     * Scan with Scratch Link (desktop Scratch Link app, or Scrub's
     * ScratchLinkKit on iPad where Web Bluetooth is unavailable).
     * @private
     */
    _scanScratchLink () {
        if (this._session) {
            this._session.disconnect();
            this._session = null;
        }
        const runtime = this.runtime;
        const ScrubSocket = getScrubSocketClass();
        let sessionRuntime = runtime;
        if (ScrubSocket) {
            if (!runtime) {
                this._emitPeripheralEvent('PERIPHERAL_REQUEST_ERROR', {
                    message: 'Scratch lost connection to',
                    extensionId: EXTENSION_ID
                });
                return;
            }
            sessionRuntime = {
                constructor: runtime.constructor,
                emit: typeof runtime.emit === 'function' ? runtime.emit.bind(runtime) : () => {},
                getScratchLinkSocket: type => new ScrubSocket(type)
            };
        } else if (!runtime || typeof runtime.getScratchLinkSocket !== 'function') {
            this._emitPeripheralEvent('PERIPHERAL_REQUEST_ERROR', {
                message: 'Scratch lost connection to',
                extensionId: EXTENSION_ID
            });
            return;
        }
        try {
            this._session = new ScratchLinkSession(sessionRuntime, {
                scrubRetry: Boolean(ScrubSocket),
                onConnected: () => {
                    this._connected = true;
                    if (this._session) this._session.startNotifications();
                },
                onMessage: base64 => {
                    const decoded = decodeStatePacket(base64ToBytes(base64));
                    if (decoded) this._state = decoded;
                },
                onReset: () => {
                    this._connected = false;
                    this._session = null;
                }
            });
        } catch (e) {
            this._session = null;
            this._emitPeripheralEvent('PERIPHERAL_REQUEST_ERROR', {
                message: 'Scratch lost connection to',
                extensionId: EXTENSION_ID
            });
        }
    }

    /**
     * Connect. Called by the runtime after scan() picked a device,
     * and by the connect block (which picks the device first).
     * @param {string} [id] - peripheral id chosen in scan()
     * @returns {Promise} resolves when connected
     */
    async connect (id) {
        if (this._connected) return;
        if (this._session) {
            this._session.connectPeripheral(id);
            return;
        }
        if (!supportsWebBluetooth()) {
            // Connect block in an environment without Web Bluetooth
            // (e.g. Scrub): start a Scratch Link scan instead; the
            // editor's connection UI lists the discovered devices.
            this._scanScratchLink();
            return;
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
        if (this._session) {
            const session = this._session;
            this._session = null;
            this._connected = false;
            this._state.buttonA = false;
            this._state.buttonB = false;
            session.disconnect();
            return;
        }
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

    isConnected () { return this._connected || Boolean(this._session && this._session.isConnected()); }
    pitch () { return this._state.pitch; }
    roll () { return this._state.roll; }
    buttonA () { return this._connected && this._state.buttonA; }
    buttonB () { return this._connected && this._state.buttonB; }
    battery () { return this._state.battery; }
    accelX () { return this._state.accelX; }
    accelY () { return this._state.accelY; }
    accelZ () { return this._state.accelZ; }
    touching () { return this._connected && this._state.touching; }
    touchX () { return this._state.touchX; }
    touchY () { return this._state.touchY; }

    async _sendCommand (bytes) {
        if (!this._connected) return;
        if (this._session) {
            await this._session.write(bytesToBase64(new Uint8Array(bytes)));
            return;
        }
        if (!this._commandChar) return;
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
