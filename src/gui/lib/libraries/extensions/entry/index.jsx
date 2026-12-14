/**
 * This is an extension for Xcratch.
 */

import iconURL from './entry-icon.png';
import insetIconURL from './inset-icon.svg';
import translations from './translations.json';
import {version as packageVersion} from '../../../../../../package.json';

/**
 * Formatter to translate the messages in this extension.
 * This will be replaced which is used in the React component.
 * @param {object} messageData - data for format-message
 * @returns {string} - translated message for the current locale
 */
let formatMessage = messageData => messageData.defaultMessage;

const version = `v${packageVersion}`;

const entry = {
    get name () {
        return formatMessage({
            id: 'm5StopWatch.entry.name',
            defaultMessage: 'M5 StopWatch',
            description: 'name of the extension'
        });
    },
    extensionId: 'm5StopWatch',
    extensionURL: 'https://naominix.github.io/xcx-m5-stopwatch/dist/m5StopWatch.mjs',
    collaborator: 'naominix',
    iconURL: iconURL,
    insetIconURL: insetIconURL,
    get description () {
        return `${formatMessage({
            defaultMessage: 'Use an M5Stack StopWatch as a tilt controller over Bluetooth',
            description: 'Description for this extension',
            id: 'm5StopWatch.entry.description'
        })} (${version})`;
    },
    tags: [],
    featured: false,
    disabled: false,
    bluetoothRequired: true,
    internetConnectionRequired: false,
    helpLink: 'https://naominix.github.io/xcx-m5-stopwatch/',
    setFormatMessage: formatter => {
        formatMessage = formatter;
    },
    translationMap: translations
};

export {entry}; // loadable-extension needs this line.
export default entry;
