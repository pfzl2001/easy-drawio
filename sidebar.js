/**
 * Easy Draw.io - Sidebar Controller
 * Handles communication with Draw.io iframe, tab isolation, and UI interactions.
 */

(function () {
    'use strict';

    // ==========================================
    // Constants & State
    // ==========================================

    const DRAWIO_ORIGIN = 'https://embed.diagrams.net';
    const EMPTY_DIAGRAM = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';
    const CODE_PLACEHOLDERS = {
        'drawio-xml': '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>',
        'mermaid': 'graph TD;\n  A[Start] --> B{Decision};\n  B -->|Yes| C[Action 1];\n  B -->|No| D[Action 2];\n  C --> E[End];\n  D --> E;',
        'plantuml': '@startuml\nAlice -> Bob: Request\nBob --> Alice: Response\n@enduml',
    };

    let currentTabId = null;
    let currentWindowId = null;
    let drawioIsReady = false;
    let pendingLoadRequest = null;
    // Queue of export requests: { mode: 'save' | 'export-drawio' | 'export-file', fileName?: string, format?: string }
    const pendingExports = [];

    // DOM References
    const iframe = document.getElementById('drawio-frame');
    const statusText = document.getElementById('status-text');
    const statusFile = document.getElementById('status-file');
    const exportMenu = document.getElementById('export-menu');
    const codeModal = document.getElementById('code-modal');

    // ==========================================
    // Toast Notification System
    // ==========================================

    let toastContainer = null;

    function showToast(message, type = 'info') {
        if (!toastContainer) {
            toastContainer = document.createElement('div');
            toastContainer.className = 'toast-container';
            document.body.appendChild(toastContainer);
        }

        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        toast.textContent = message;
        toastContainer.appendChild(toast);

        setTimeout(() => {
            if (toast.parentNode) toast.parentNode.removeChild(toast);
        }, 3000);
    }

    // ==========================================
    // Draw.io Communication & Tab Data Loading
    // ==========================================

    function sanitizeFilename(name, fallback) {
        const cleaned = String(name || '')
            .replace(/\.(xml|png|svg|drawio)$/i, '')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .trim();
        return cleaned || fallback;
    }

    function escapeXmlAttr(value) {
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    function requestTabId() {
        const sendQuery = (windowId) => {
            chrome.runtime.sendMessage({ action: 'getTabId', windowId }, (response) => {
                if (chrome.runtime.lastError) return;
                if (response && typeof response.tabId === 'number') {
                    const isNewTab = currentTabId !== response.tabId;
                    currentTabId = response.tabId;
                    if (typeof response.windowId === 'number') currentWindowId = response.windowId;
                    statusFile.textContent = `Tab Context: #${currentTabId}`;
                    if (isNewTab && drawioIsReady && !pendingLoadRequest) {
                        loadDataForCurrentTab();
                    }
                } else {
                    statusFile.textContent = 'Global Context';
                }
            });
        };

        if (chrome.windows && chrome.windows.getCurrent) {
            chrome.windows.getCurrent((win) => {
                if (!chrome.runtime.lastError && win && typeof win.id === 'number') {
                    currentWindowId = win.id;
                    sendQuery(win.id);
                } else {
                    sendQuery(undefined);
                }
            });
        } else {
            sendQuery(undefined);
        }
    }

    requestTabId();

    function getStorageKey(tabId = currentTabId) {
        return tabId !== null ? `drawio_data_tab_${tabId}` : 'drawio_data_global';
    }

    function loadDataForCurrentTab() {
        const requestedTabId = currentTabId;
        const storageKey = getStorageKey(requestedTabId);
        chrome.storage.local.get([storageKey], (result) => {
            if (chrome.runtime.lastError) {
                updateStatus('Storage read error', false);
                return;
            }
            // Ignore stale async callback if user already switched tabs
            if (requestedTabId !== currentTabId) return;
            const xml = result[storageKey] || EMPTY_DIAGRAM;
            sendLoadMessage({ action: 'load', xml, autosave: 1 });
        });
    }

    /**
     * Send an action to the Draw.io iframe using the embed protocol.
     */
    function sendToDrawio(message) {
        if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage(JSON.stringify(message), DRAWIO_ORIGIN);
        }
    }

    function sendLoadMessage(loadMsg) {
        if (!drawioIsReady) {
            pendingLoadRequest = loadMsg;
            showToast('Queued until Draw.io finishes loading', 'warning');
            return;
        }
        sendToDrawio(loadMsg);
    }

    /**
     * Handle all messages coming from the Draw.io iframe.
     */
    window.addEventListener('message', (event) => {
        if (event.origin !== DRAWIO_ORIGIN) return;
        if (iframe && event.source !== iframe.contentWindow) return;
        if (!event.data || typeof event.data !== 'string') return;
        try {
            const msg = JSON.parse(event.data);
            handleDrawioMessage(msg);
        } catch (e) {
            // Not a JSON message, ignore
        }
    });

    function handleDrawioMessage(msg) {
        switch (msg.event) {
            case 'init':
                drawioIsReady = true;
                updateStatus('Connected', true);
                if (pendingLoadRequest) {
                    const queued = pendingLoadRequest;
                    pendingLoadRequest = null;
                    sendToDrawio(queued);
                } else {
                    loadDataForCurrentTab();
                }
                break;

            case 'save':
            case 'autosave':
                if (msg.xml) {
                    const storageKey = getStorageKey();
                    chrome.storage.local.set({ [storageKey]: msg.xml }, () => {
                        if (chrome.runtime.lastError) {
                            updateStatus('Save failed', false);
                            showToast('Failed to save diagram locally', 'error');
                            return;
                        }
                        updateStatus(msg.event === 'autosave' ? 'Auto-saved' : 'Saved', true);
                        if (msg.event === 'save') {
                            showToast('Diagram saved for this tab', 'success');
                            sendToDrawio({ action: 'status', message: 'Saved', modified: false });
                        }
                    });
                }
                break;

            case 'export':
                handleExport(msg);
                break;

            case 'load':
                updateStatus('Ready', true);
                break;

            case 'configure':
                sendToDrawio({
                    action: 'configure',
                    config: {
                        defaultFonts: ['Helvetica', 'Arial', 'Times New Roman', 'PingFang SC', 'Microsoft YaHei'],
                    },
                });
                break;
        }
    }

    /**
     * Render XML directly to Draw.io
     */
    function renderXmlToDrawio(xmlString) {
        sendLoadMessage({
            action: 'load',
            xml: xmlString,
            autosave: 1,
        });
    }

    function renderMermaidToDrawio(mermaidCode) {
        sendLoadMessage({
            action: 'load',
            descriptor: {
                format: 'mermaid',
                data: mermaidCode,
            },
            autosave: 1,
        });
    }

    // ==========================================
    // Export & Download
    // ==========================================

    function handleExport(msg) {
        const req = pendingExports.shift() || { mode: 'export-file' };
        const payload = msg.data || msg.xml;

        if (req.mode === 'save') {
            if (payload) {
                const storageKey = getStorageKey(req.tabId !== undefined ? req.tabId : currentTabId);
                chrome.storage.local.set({ [storageKey]: payload }, () => {
                    if (chrome.runtime.lastError) {
                        updateStatus('Save failed', false);
                        showToast('Failed to save diagram locally', 'error');
                        return;
                    }
                    updateStatus('Saved', true);
                    showToast('Diagram saved for this tab', 'success');
                    sendToDrawio({ action: 'status', message: 'Saved', modified: false });
                });
            }
            return;
        }

        if (!payload) {
            showToast('No diagram data received for export', 'error');
            return;
        }

        const defaultName = `diagram_tab_${currentTabId !== null ? currentTabId : 'export'}`;
        const fileName = req.fileName || defaultName;

        if (req.mode === 'export-drawio') {
            const ext = req.format === 'xml' ? 'xml' : 'drawio';
            if (typeof payload === 'string' && payload.startsWith('data:')) {
                downloadDataUrl(payload, `${fileName}.${ext}`);
            } else {
                downloadTextFile(payload, `${fileName}.${ext}`, 'application/xml');
            }
            showToast(`Exported as ${ext.toUpperCase()}`, 'success');
            return;
        }

        if (msg.format === 'png') {
            downloadDataUrl(payload, `${fileName}.png`);
        } else if (msg.format === 'svg' || msg.format === 'xmlsvg') {
            if (typeof payload === 'string' && payload.startsWith('data:')) {
                downloadDataUrl(payload, `${fileName}.svg`);
            } else {
                downloadTextFile(payload, `${fileName}.svg`, 'image/svg+xml');
            }
        } else {
            if (typeof payload === 'string' && payload.startsWith('data:')) {
                downloadDataUrl(payload, `${fileName}.${msg.format || 'xml'}`);
            } else {
                downloadTextFile(payload, `${fileName}.${msg.format || 'xml'}`, 'application/xml');
            }
        }

        showToast(`Exported as ${(msg.format || 'xml').toUpperCase()}`, 'success');
    }

    function downloadTextFile(content, filename, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        triggerDownload(url, filename);
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    function downloadDataUrl(dataUrl, filename) {
        triggerDownload(dataUrl, filename);
    }

    function triggerDownload(url, filename) {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    function requestExport(format) {
        const defaultName = `diagram_tab_${currentTabId !== null ? currentTabId : 'export'}`;
        const rawName = prompt('Enter file name for export:', defaultName);
        if (rawName === null) {
            closeExportMenu();
            return;
        }
        const fileName = sanitizeFilename(rawName, defaultName);

        if (format === 'xml' || format === 'drawio') {
            if (drawioIsReady) {
                pendingExports.push({ mode: 'export-drawio', fileName, format });
                sendToDrawio({ action: 'export', format: 'xml' });
            } else {
                const storageKey = getStorageKey();
                chrome.storage.local.get([storageKey], (result) => {
                    if (!chrome.runtime.lastError && result[storageKey]) {
                        const extension = format === 'drawio' ? '.drawio' : '.xml';
                        downloadTextFile(result[storageKey], `${fileName}${extension}`, 'application/xml');
                        showToast(`Exported as ${format.toUpperCase()}`, 'success');
                    } else {
                        showToast('No diagram to export', 'error');
                    }
                });
            }
        } else {
            if (!drawioIsReady) {
                showToast('Draw.io is still loading, please try again', 'warning');
                closeExportMenu();
                return;
            }
            pendingExports.push({ mode: 'export-file', fileName, format });
            sendToDrawio({
                action: 'export',
                format: format,
                spin: 'Exporting...',
            });
        }
        closeExportMenu();
    }

    // ==========================================
    // Save (to storage, not download)
    // ==========================================

    function triggerSave() {
        if (!drawioIsReady) {
            showToast('Draw.io is still loading', 'warning');
            return;
        }
        pendingExports.push({ mode: 'save', tabId: currentTabId });
        sendToDrawio({ action: 'export', format: 'xml' });
    }

    // ==========================================
    // UI: Status
    // ==========================================

    function updateStatus(text, connected = false) {
        statusText.innerHTML = `<span class="status-dot ${connected ? 'connected' : ''}"></span> ${escapeHtml(text)}`;
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // ==========================================
    // Code-to-Diagram Interface
    // ==========================================

    function convertPlantumlToXml(code) {
        const imageUrl = `https://www.plantuml.com/plantuml/svg/~h${plantumlHexEncode(code)}`;
        return `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
      <mxCell id="2" value="" style="${escapeXmlAttr(`shape=image;editableCssRules=.*;image=${imageUrl};`)}" vertex="1" parent="1">
        <mxGeometry x="20" y="20" width="400" height="300" as="geometry"/>
      </mxCell>
    </root></mxGraphModel>`;
    }

    function insertDiagramFromCode(codeType, codeString) {
        if (!codeString || !codeString.trim()) {
            showToast('Please enter some code/XML', 'error');
            return;
        }

        const trimmed = codeString.trim();

        if (codeType === 'drawio-xml') {
            renderXmlToDrawio(trimmed);
            showToast('Imported Draw.io XML', 'success');
        } else if (codeType === 'mermaid') {
            renderMermaidToDrawio(trimmed);
            showToast('Inserted Mermaid diagram', 'success');
        } else if (codeType === 'plantuml') {
            renderXmlToDrawio(convertPlantumlToXml(trimmed));
            showToast('Inserted PlantUML diagram', 'success');
        }
        closeCodeModal();
    }

    // Official PlantUML uncompressed UTF-8 hex encoding (~h prefix)
    function plantumlHexEncode(text) {
        const bytes = new TextEncoder().encode(text);
        let hex = '';
        for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, '0');
        }
        return hex;
    }

    // ==========================================
    // Auto-Detect from AI Pages (Feature 6)
    // ==========================================

    let autoUpdateEnabled = true;
    let pendingDetection = null;
    const notifyBar = document.getElementById('notify-bar');
    const btnAutoUpdate = document.getElementById('btn-auto-update');

    chrome.storage.local.get(['easydrawio_auto_update'], (result) => {
        if (result.easydrawio_auto_update !== undefined) {
            autoUpdateEnabled = result.easydrawio_auto_update;
        }
        updateAutoUpdateUI();
    });

    function updateAutoUpdateUI() {
        if (btnAutoUpdate) {
            btnAutoUpdate.classList.toggle('auto-on', autoUpdateEnabled);
            btnAutoUpdate.classList.toggle('auto-off', !autoUpdateEnabled);
            btnAutoUpdate.title = `Auto-update: ${autoUpdateEnabled ? 'ON' : 'OFF'} (click to toggle)`;
        }
    }

    function toggleAutoUpdate() {
        autoUpdateEnabled = !autoUpdateEnabled;
        chrome.storage.local.set({ easydrawio_auto_update: autoUpdateEnabled });
        updateAutoUpdateUI();
        showToast(`Auto-update ${autoUpdateEnabled ? 'enabled' : 'disabled'}`, 'info');
    }

    function showNotifyBar(payload, type) {
        pendingDetection = { payload, type };
        if (notifyBar) {
            const typeLabels = { xml: 'Draw.io XML', mermaid: 'Mermaid', plantuml: 'PlantUML' };
            const label = typeLabels[type] || 'Draw.io XML';
            const textEl = notifyBar.querySelector('.notify-text');
            if (textEl) textEl.textContent = `New ${label} detected from AI!`;
            notifyBar.classList.add('visible');
        }
    }

    function hideNotifyBar() {
        pendingDetection = null;
        if (notifyBar) notifyBar.classList.remove('visible');
    }

    function applyDetectedDiagram(payload, type) {
        if (type === 'mermaid') {
            renderMermaidToDrawio(payload);
        } else if (type === 'plantuml') {
            renderXmlToDrawio(convertPlantumlToXml(payload));
        } else {
            renderXmlToDrawio(payload);
        }
    }

    function applyPendingDetection() {
        if (!pendingDetection) return;
        applyDetectedDiagram(pendingDetection.payload, pendingDetection.type);
        showToast('Diagram updated from AI response!', 'success');
        hideNotifyBar();
    }

    // Listen for messages from background (content script relay + tab events)
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {

        // AI-detected diagram code
        if (request.action === 'xmlDetectedForSidebar' && request.xml) {
            if (currentTabId !== null && request.sourceTabId !== null && request.sourceTabId !== currentTabId) {
                return; // Ignore from other tabs
            }

            const type = request.type || 'xml';

            if (autoUpdateEnabled) {
                applyDetectedDiagram(request.xml, type);
                showToast('Diagram auto-updated from AI!', 'success');
            } else {
                showNotifyBar(request.xml, type);
            }
        }

        // Tab switched — reload data only if the switch happened in this sidebar's window
        if (request.action === 'tabActivated' && typeof request.tabId === 'number') {
            if (currentWindowId !== null && typeof request.windowId === 'number' && request.windowId !== currentWindowId) {
                return;
            }
            if (currentTabId !== request.tabId) {
                currentTabId = request.tabId;
                hideNotifyBar();
                statusFile.textContent = `Tab Context: #${currentTabId}`;
                if (drawioIsReady) {
                    loadDataForCurrentTab();
                }
            }
        }

        // Tab page reloaded
        if (request.action === 'tabUpdated' && typeof request.tabId === 'number') {
            if (request.tabId === currentTabId) {
                updateStatus('Page refreshed', true);
            }
        }
    });

    // Bind auto-update toggle button
    if (btnAutoUpdate) btnAutoUpdate.addEventListener('click', toggleAutoUpdate);

    // Bind notification bar buttons
    const btnNotifyUpdate = document.getElementById('btn-notify-update');
    if (btnNotifyUpdate) btnNotifyUpdate.addEventListener('click', applyPendingDetection);

    const btnNotifyDismiss = document.getElementById('btn-notify-dismiss');
    if (btnNotifyDismiss) btnNotifyDismiss.addEventListener('click', hideNotifyBar);

    // ==========================================
    // UI: Toggles & Event Listeners
    // ==========================================

    function toggleExportMenu() {
        const isOpen = exportMenu.classList.contains('open');
        closeAllMenus();
        if (!isOpen) {
            exportMenu.classList.add('open');
            document.getElementById('btn-export').classList.add('active');
        }
    }

    function closeExportMenu() {
        exportMenu.classList.remove('open');
        const btn = document.getElementById('btn-export');
        if (btn) btn.classList.remove('active');
    }

    function openCodeModal() {
        closeAllMenus();
        codeModal.classList.add('open');
    }

    function closeCodeModal() {
        codeModal.classList.remove('open');
        document.getElementById('code-input').value = '';
    }

    function closeAllMenus() {
        closeExportMenu();
    }

    // Bind Buttons
    const btnNew = document.getElementById('btn-new');
    if (btnNew) {
        btnNew.addEventListener('click', () => {
            if (confirm('Create a new diagram? This will clear current work in this isolated tab.')) {
                renderXmlToDrawio(EMPTY_DIAGRAM);
                const storageKey = getStorageKey();
                chrome.storage.local.set({ [storageKey]: EMPTY_DIAGRAM });
            }
        });
    }

    const btnSave = document.getElementById('btn-save');
    if (btnSave) btnSave.addEventListener('click', triggerSave);

    const btnExport = document.getElementById('btn-export');
    if (btnExport) btnExport.addEventListener('click', toggleExportMenu);

    const btnCode = document.getElementById('btn-code');
    if (btnCode) btnCode.addEventListener('click', openCodeModal);

    document.querySelectorAll('.dropdown-item[data-format]').forEach((btn) => {
        btn.addEventListener('click', () => {
            requestExport(btn.dataset.format);
        });
    });

    const btnCloseCode = document.getElementById('btn-close-code');
    if (btnCloseCode) btnCloseCode.addEventListener('click', closeCodeModal);

    const btnCancelCode = document.getElementById('btn-cancel-code');
    if (btnCancelCode) btnCancelCode.addEventListener('click', closeCodeModal);

    const codeTypeSelect = document.getElementById('code-type');
    const codeInputEl = document.getElementById('code-input');
    if (codeTypeSelect && codeInputEl) {
        const syncPlaceholder = () => {
            codeInputEl.placeholder = CODE_PLACEHOLDERS[codeTypeSelect.value] || '';
        };
        codeTypeSelect.addEventListener('change', syncPlaceholder);
        syncPlaceholder();
    }

    const btnInsertCode = document.getElementById('btn-insert-code');
    if (btnInsertCode) {
        btnInsertCode.addEventListener('click', () => {
            const codeType = codeTypeSelect ? codeTypeSelect.value : 'drawio-xml';
            const codeString = codeInputEl ? codeInputEl.value : '';
            insertDiagramFromCode(codeType, codeString);
        });
    }

    if (codeModal) {
        codeModal.addEventListener('click', (e) => {
            if (e.target === codeModal) closeCodeModal();
        });
    }

    document.addEventListener('click', (e) => {
        if (!e.target.closest('#export-menu') && !e.target.closest('#btn-export')) {
            closeExportMenu();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey) {
            if (e.key === 's' || e.key === 'S') {
                e.preventDefault();
                triggerSave();
            }
        }
        if (e.key === 'Escape') {
            closeAllMenus();
            closeCodeModal();
        }
    });

    // Init
    updateStatus('Loading...', false);

})();
