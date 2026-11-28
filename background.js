// Shows the active Catppuccin theme on the extension icon: "M" = Macchiato (dark), "L" = Latte (light).
importScripts('settings.js');

const badge = (theme) => {
  chrome.action.setBadgeText({ text: { macchiato: 'M', latte: 'L' }[theme] || '' });
  chrome.action.setBadgeBackgroundColor({ color: '#8839ef' });
};
const refresh = () => chrome.storage.sync.get(SNCL_STORAGE_QUERY, (s) => badge(snclSettings(s).theme));

chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'sync' && (changes.theme || changes.dark)) refresh(); });
