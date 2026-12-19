// ─────────────────────────────────────────────────────────────
//  BitMask — Main Application Controller
// ─────────────────────────────────────────────────────────────

const BitMaskApp = (() => {
  // ── State ──────────────────────────────────────────────────
  let peerId = null;
  let nickname = '';
  let keyPair = null;
  let publicKeyBase64 = null;
  let sharedKey = null;
  let currentRoomId = null;
  let connectedPeerId = null;
  let connectedPeerPublicKey = null;
  let peerNicknames = new Map();
  let messageTTL = 30000; // default 30s
  let typingTimeout = null;
  let isTypingSent = false;
  let messageTimers = new Map(); // msgId -> timer
  let messageRegistry = new Map(); // msgId -> { element, text, type }
  let mediaUrls = new Map(); // msgId -> local blob URL
  let activeViewOnceCleanup = null;
  let activeViewOnceMsgId = null;
  let incomingFileTransfers = new Map();
  let replyTarget = null;
  let qualityInterval = null;
  let qrScannerStream = null;
  let qrScannerFrame = null;
  let qrDetector = null;
  let qrScanBusy = false;
  let qrInviteToken = null;
  let qrInvitePayload = null;
  let qrInviteExpiresAt = null;
  let roomInviteToken = null;
  let roomInvitePayload = null;
  let roomInviteExpiresAt = null;
  let inviteExpiryTimer = null;
  let pendingInviteToken = null;
  let reconnectInProgress = false;
  let reconnectToastShown = false;
  let deferredInstallPrompt = null;

  // ── Group State ────────────────────────────────────────────
  let isGroupChat = false;
  let groupKey = null;          // AES-256 CryptoKey for group encryption
  let roomCode = null;          // 6-char room code
  let isHost = false;
  let roomHostPeerId = null;
  let groupMembers = new Map(); // peerId -> { publicKey }
  let typingPeers = new Set();  // peer IDs currently typing

  // ── New Features State ─────────────────────────────────────
  let isViewOnceActive = false;

  // ── DOM References ─────────────────────────────────────────
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);
  const on = (sel, event, handler) => $(sel)?.addEventListener(event, handler);

  // ══════════════════════════════════════════════════════════
  //  INITIALIZATION
  // ══════════════════════════════════════════════════════════

  async function init() {
    // Register these before identity loading/network setup. Chromium can
    // dispatch beforeinstallprompt very early in the page lifecycle.
    setupInstallPrompt();
    registerServiceWorker();

    // 1. Check if identity is locked with a passphrase
    if (BitMaskIdentity.isLocked()) {
      showUnlockView();
      setupUnlockHandlers();
      return; // Don't proceed until unlocked
    }

    // 2. Try to load saved identity (localStorage or sessionStorage)
    const saved = await BitMaskIdentity.load();

    if (saved) {
      peerId = saved.peerId;
      nickname = saved.nickname || BitMaskIdentity.generateRandomNickname();
      keyPair = saved.keyPair;
      publicKeyBase64 = saved.publicKeyBase64;
    } else {
      // Generate fresh identity
      await generateNewIdentity(false);
    }

    // 3. Sync UI state
    updatePeerIdDisplay();
    syncSoundToggle();
    syncRememberMeToggle();
    setupViewportHeightSync();

    // 4. Set up event handlers
    setupSocketHandlers();
    setupUIHandlers();
    setupModalHandlers();
    setupFileHandlers();
    setupThemeSealSync();

    // 5. Connect to server
    BitMaskSocket.connect();

    // Show landing
    showView('landing-view');
    setTimeout(checkUrlHash, 700);
  }

  async function generateNewIdentity(reRegister = true) {
    peerId = BitMaskCrypto.generatePeerId();
    nickname = BitMaskIdentity.generateRandomNickname();
    keyPair = await BitMaskCrypto.generateKeyPair();
    publicKeyBase64 = await BitMaskCrypto.exportPublicKey(keyPair.publicKey);

    // Save identity
    nickname = await BitMaskIdentity.save(peerId, keyPair, publicKeyBase64, nickname);

    if (reRegister) {
      updatePeerIdDisplay();
      try {
        await registerWithCollisionRecovery();
        showToast('New identity generated.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  }

  async function registerWithCollisionRecovery(maxAttempts = 6) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await BitMaskSocket.register(peerId, publicKeyBase64);
        return attempt > 0;
      } catch (err) {
        const isCollision = err?.code === 'PEER_ID_COLLISION' || /collision/i.test(err?.message || '');
        if (!isCollision || attempt === maxAttempts - 1) throw err;

        // Avoid overwriting another active tab's remembered localStorage identity.
        if (BitMaskIdentity.isPersistent()) {
          BitMaskIdentity.setStorageMode('session');
          syncRememberMeToggle();
        }
        peerId = BitMaskCrypto.generatePeerId();
        keyPair = await BitMaskCrypto.generateKeyPair();
        publicKeyBase64 = await BitMaskCrypto.exportPublicKey(keyPair.publicKey);
        nickname = await BitMaskIdentity.save(peerId, keyPair, publicKeyBase64, nickname);
        updatePeerIdDisplay();
      }
    }
    return false;
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      window.location.reload();
    });

    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((registration) => {
      registration.update().catch(() => {});
    }).catch((err) => {
      // Offline caching is an enhancement; never block the chat if it is unavailable.
      console.info('[BitMask] Offline cache unavailable:', err.message);
    });
  }

  function setupInstallPrompt() {
    if (window.__bitmaskInstallPromptReady) return;
    window.__bitmaskInstallPromptReady = true;

    const installButton = $('#install-app-btn');
    if (installButton && !installButton.dataset.installHandlerAttached) {
      installButton.addEventListener('click', handleInstallClick);
      installButton.dataset.installHandlerAttached = 'true';
    }

    syncInstallButton();

    window.addEventListener('beforeinstallprompt', (event) => {
      if (isStandaloneDisplayMode() || window.BitMaskConfig?.isNative) return;
      event.preventDefault();
      deferredInstallPrompt = event;
      syncInstallButton();
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      $('#install-app-btn')?.classList.add('hidden');
      showToast('BitMask installed. You can open it from your apps.', 'success');
    });

    const displayModeQuery = window.matchMedia?.('(display-mode: standalone)');
    displayModeQuery?.addEventListener?.('change', syncInstallButton);
  }

  function isStandaloneDisplayMode() {
    return Boolean(
      window.matchMedia?.('(display-mode: standalone)')?.matches ||
      window.navigator.standalone === true ||
      window.document.referrer.startsWith('android-app://')
    );
  }

  function getInstallPlatform() {
    const userAgent = navigator.userAgent || '';
    const platform = navigator.platform || '';
    const isIOS = /iphone|ipad|ipod/i.test(userAgent) ||
      (platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    return {
      isIOS,
      isAndroid: /android/i.test(userAgent),
    };
  }

  function syncInstallButton() {
    const installButton = $('#install-app-btn');
    if (!installButton) return;

    if (isStandaloneDisplayMode() || window.BitMaskConfig?.isNative) {
      installButton.classList.add('hidden');
      return;
    }

    const { isIOS } = getInstallPlatform();
    installButton.classList.remove('hidden');
    installButton.textContent = isIOS ? 'Add to Home Screen' : 'Install app';
    installButton.setAttribute('aria-label', isIOS
      ? 'Add BitMask to your home screen'
      : 'Install BitMask as an app');
  }

  async function handleInstallClick() {
    if (deferredInstallPrompt) {
      const installPrompt = deferredInstallPrompt;
      deferredInstallPrompt = null;
      try {
        await installPrompt.prompt();
        const result = await installPrompt.userChoice;
        if (result.outcome === 'accepted') {
          $('#install-app-btn')?.classList.add('hidden');
        } else {
          showToast('Installation was cancelled. You can try again anytime.', 'info');
          syncInstallButton();
        }
      } catch (err) {
        console.info('[BitMask] Install prompt unavailable:', err.message);
        syncInstallButton();
        showInstallHelp();
      }
      return;
    }

    showInstallHelp();
  }

  function showInstallHelp() {
    const title = $('#install-modal-title');
    const description = $('#install-modal-description');
    const steps = $('#install-steps');
    const note = $('#install-modal-note');
    if (!title || !description || !steps || !note) return;

    const { isIOS, isAndroid } = getInstallPlatform();
    let heading = 'Install BitMask';
    let copy = 'Add BitMask to your device for a faster, app-like experience.';
    let instructions = [];
    let noteText = '';

    if (isIOS) {
      heading = 'Add BitMask to Home Screen';
      copy = 'Safari does not show an automatic install prompt. Use the Share menu to add BitMask manually.';
      instructions = [
        'Open this page in Safari.',
        'Tap the Share button in the browser toolbar.',
        'Choose “Add to Home Screen”, then tap Add.',
      ];
      noteText = 'Open BitMask from the new home-screen icon to use it as an app.';
    } else if (isAndroid) {
      heading = 'Install BitMask on Android';
      copy = 'If the browser prompt is unavailable, install BitMask from the browser menu.';
      instructions = [
        'Open this page in Chrome over HTTPS.',
        'Tap the browser menu ⋮ in the top-right corner.',
        'Choose “Install app” or “Add to Home screen”, then confirm.',
      ];
      noteText = window.isSecureContext
        ? 'The install option can take a few seconds to appear after the page loads.'
        : 'PWA installation requires an HTTPS address. Open the deployed HTTPS URL first.';
    } else {
      copy = 'Use your browser’s install control to add BitMask to your desktop or phone.';
      instructions = [
        'Open this page over HTTPS.',
        'Use the install icon in the address bar or the browser menu.',
        'Confirm the installation when your browser asks.',
      ];
      noteText = 'On iPhone or iPad, open BitMask in Safari and use Share → Add to Home Screen.';
    }

    title.textContent = heading;
    description.textContent = copy;
    note.textContent = noteText;
    steps.replaceChildren(...instructions.map((instruction, index) => {
      const item = document.createElement('li');
      const number = document.createElement('span');
      const text = document.createElement('span');
      number.className = 'install-step-number';
      number.textContent = String(index + 1).padStart(2, '0');
      text.textContent = instruction;
      item.append(number, text);
      return item;
    }));

    openModal('install-modal');
  }

  function syncIdentityModeChip() {
    const chip = $('#identity-mode-chip');
    if (!chip) return;
    if (BitMaskIdentity.isLocked()) {
      chip.textContent = 'Passphrase locked';
    } else if (BitMaskIdentity.isPersistent()) {
      chip.textContent = 'Saved in browser';
    } else {
      chip.textContent = 'Ephemeral tab key';
    }
  }

  function updatePeerIdDisplay() {
    $('#peer-id-display').textContent = formatPeerId(peerId);
    $('#peer-id-raw').textContent = peerId;
    syncNicknameInput();
    window.BitMaskTheme?.renderPeerSeal($('#peer-seal-canvas'), peerId);
    syncIdentityModeChip();
  }

  function syncNicknameInput() {
    const input = $('#nickname-input');
    if (input) input.value = nickname || '';
  }

  function getPeerDisplayName(pid, shortFallback = false) {
    if (!pid) return shortFallback ? 'Peer' : '----';
    if (pid === peerId && nickname) return nickname;
    const known = peerNicknames.get(pid);
    if (known) return known;
    return shortFallback ? `${pid.slice(0, 8)}...` : formatPeerId(pid);
  }

  function rememberPeerNickname(pid, rawName) {
    const clean = BitMaskIdentity.normalizeNickname(rawName);
    if (!pid || !clean) return;
    if (peerNicknames.get(pid) === clean) return;
    peerNicknames.set(pid, clean);

    if (!isGroupChat && pid === connectedPeerId) {
      const nameEl = $('#connected-peer-name');
      if (nameEl) {
        nameEl.textContent = clean;
        nameEl.classList.remove('hidden');
      }
    }
    if (isGroupChat) {
      renderMembersList();
      $$('.message-sender').forEach((el) => {
        if (el.dataset.senderPeerId === pid) {
          el.textContent = clean;
        }
      });
    }
  }

  async function broadcastProfileNickname() {
    const key = isGroupChat ? groupKey : sharedKey;
    if (!key || !currentRoomId || !nickname) return;
    try {
      const payload = { kind: 'profile', nickname };
      const { cipher, nonce } = await BitMaskCrypto.encrypt(key, JSON.stringify(payload));
      await BitMaskSocket.sendMessage(currentRoomId, cipher, nonce, 30000);
    } catch {
      // Non-critical metadata sync
    }
  }

  function setupThemeSealSync() {
    if (window.__bitmaskThemeSyncAttached) return;
    window.__bitmaskThemeSyncAttached = true;
    window.addEventListener('bitmask:themechange', () => {
      if (peerId) window.BitMaskTheme?.renderPeerSeal($('#peer-seal-canvas'), peerId);
      if (connectedPeerId) window.BitMaskTheme?.renderPeerSeal($('#chat-peer-seal'), connectedPeerId);
    });
  }

  // ══════════════════════════════════════════════════════════
  //  UNLOCK FLOW (Passphrase-locked identity)
  // ══════════════════════════════════════════════════════════

  function showUnlockView() {
    showView('unlock-view');
    const lockedId = BitMaskIdentity.getLockedPeerId();
    if (lockedId) {
      $('#locked-peer-id').textContent = formatPeerId(lockedId);
    }
  }

  function setupUnlockHandlers() {
    // Unlock form
    $('#unlock-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const passphrase = $('#unlock-passphrase').value;
      if (!passphrase) return;

      try {
        const identity = await BitMaskIdentity.unlockWithPassphrase(passphrase);
        peerId = identity.peerId;
        nickname = identity.nickname || BitMaskIdentity.generateRandomNickname();
        keyPair = identity.keyPair;
        publicKeyBase64 = identity.publicKeyBase64;

        // Continue normal init
        updatePeerIdDisplay();
        syncSoundToggle();
        syncRememberMeToggle();
        setupSocketHandlers();
        setupUIHandlers();
        setupModalHandlers();
        setupFileHandlers();
        setupThemeSealSync();
        BitMaskSocket.connect();
        showView('landing-view');
        setTimeout(checkUrlHash, 700);
        showToast('Identity unlocked!', 'success');
        BitMaskSound.playConnect();
      } catch (err) {
        showToast('Wrong passphrase.', 'error');
        $('#unlock-passphrase').value = '';
        $('#unlock-passphrase').focus();
      }
    });

    // Skip → use new identity
    $('#unlock-skip-btn').addEventListener('click', async () => {
      BitMaskIdentity.removeLock();
      BitMaskIdentity.clear();
      await generateNewIdentity(false);
      updatePeerIdDisplay();
      syncSoundToggle();
      syncRememberMeToggle();
      setupSocketHandlers();
      setupUIHandlers();
      setupModalHandlers();
      setupFileHandlers();
      setupThemeSealSync();
      BitMaskSocket.connect();
      showView('landing-view');
      setTimeout(checkUrlHash, 700);
      showToast('Started with a fresh identity.', 'info');
    });
  }

  // ══════════════════════════════════════════════════════════
  //  SOCKET EVENT HANDLERS
  // ══════════════════════════════════════════════════════════

  function setupSocketHandlers() {
    BitMaskSocket.on('onRelayUnavailable', () => {
      updateStatus('online');
    });

    BitMaskSocket.on('onConnect', async ({ reconnected = false } = {}) => {
      reconnectToastShown = false;
      try {
        const regenerated = await registerWithCollisionRecovery();
        updateStatus('online');
        updateChatSessionStatus('online');
        updateRetryButtons(false);
        startQualityMonitor();
        if (reconnected) {
          showToast('Connection restored. Rejoining your secure session…', 'success');
          await restoreActiveSession();
        } else if (regenerated) {
          showToast('Assigned a fresh Peer ID because the previous ID was active elsewhere.', 'info');
        } else {
          showToast('Identity secured. You are online.', 'success');
        }
      } catch (err) {
        updateStatus('offline');
        updateChatSessionStatus('offline');
        showToast(err.message, 'error');
        updateRetryButtons(true);
      }
    });

    BitMaskSocket.on('onReconnecting', (attempt) => {
      updateStatus('reconnecting');
      updateChatSessionStatus('reconnecting');
      updateRetryButtons(true);
      const attemptLabel = Number.isFinite(attempt) ? ` Attempt ${attempt}.` : '';
      if (!reconnectToastShown) {
        showToast(`Connection lost. Reconnecting…${attemptLabel}`, 'warning');
        reconnectToastShown = true;
      }
    });

    BitMaskSocket.on('onReconnectFailed', () => {
      updateStatus('offline');
      updateChatSessionStatus('offline');
      updateRetryButtons(true);
      showToast('Automatic reconnect is still unavailable. Try again when your network is ready.', 'warning');
    });

    BitMaskSocket.on('onDisconnect', () => {
      updateStatus('offline');
      updateChatSessionStatus('offline');
      updateRetryButtons(true);
      stopQualityMonitor();
      window.BitMaskCall?.handleTransportDisconnect();
      BitMaskSound.playDisconnect();
      if (!reconnectToastShown) {
        showToast('Connection lost. Reconnecting…', 'warning');
        reconnectToastShown = true;
      }
    });

    BitMaskSocket.on('onReconnectError', (message) => {
      updateStatus('reconnecting');
      updateChatSessionStatus('reconnecting');
      updateRetryButtons(true);
      console.info('[BitMask] Reconnect attempt failed:', message);
    });

    // ── 1:1 Peer Connected (incoming connection) ──
    BitMaskSocket.on('onPeerConnected', async (data) => {
      try {
        const peerPubKey = await BitMaskCrypto.importPublicKey(data.peerPublicKey);
        sharedKey = await BitMaskCrypto.deriveSharedKey(keyPair.privateKey, peerPubKey);
        currentRoomId = data.roomId;
        connectedPeerId = data.peerId;
        connectedPeerPublicKey = data.peerPublicKey;
        isGroupChat = false;
        hideInviteQrModals();
        switchToChat(data.peerId);
        broadcastProfileNickname();
        BitMaskSound.playConnect();
        showToast('Peer connected to you!', 'success');
      } catch (err) {
        showToast('Failed to establish encryption: ' + err.message, 'error');
      }
    });

    // ── 1:1 Peer Disconnected ──
    BitMaskSocket.on('onPeerDisconnected', () => {
      if (isGroupChat) return; // groups use peer-left
      if (!BitMaskSocket.isConnected()) {
        addSystemMessage('Peer connection interrupted. Waiting for the secure session to return…');
        return;
      }
      window.BitMaskCall?.hangup(false);
      addSystemMessage('Peer disconnected. Messages self-destructing...');
      BitMaskSound.playDisconnect();
      destroyAllMessages();
      setTimeout(() => {
        switchToLanding();
        resetChatState();
      }, 2000);
    });

    // ── Group: Peer Joined ──
    BitMaskSocket.on('onPeerJoined', async (data) => {
      if (!isGroupChat || data.roomId !== currentRoomId) return;

      groupMembers.set(data.peerId, { publicKey: data.publicKey });
      updateMemberCount(data.memberCount);
      updateRoomControlsUI();
      renderMembersList();
      if ($('#room-created-modal') && !$('#room-created-modal').classList.contains('hidden')) {
        hideInviteQrModals();
        if ($('#chat-view')?.classList.contains('hidden')) {
          switchToGroupChat();
        }
      } else if ($('#qr-modal') && !$('#qr-modal').classList.contains('hidden')) {
        hideInviteQrModals();
      }
      addSystemMessage(`${getPeerDisplayName(data.peerId, true)} joined the room.`);
      BitMaskSound.playConnect();

      // If I'm the host, distribute the group key to the new peer
      if (isHost && groupKey) {
        try {
          const peerPubKey = await BitMaskCrypto.importPublicKey(data.publicKey);
          const pairwiseKey = await BitMaskCrypto.deriveSharedKey(keyPair.privateKey, peerPubKey);
          const rawGroupKey = await BitMaskCrypto.exportRawKey(groupKey);
          const { cipher, nonce } = await BitMaskCrypto.encrypt(pairwiseKey, rawGroupKey);
          await BitMaskSocket.distributeKey(currentRoomId, data.peerId, cipher, nonce);
          await broadcastProfileNickname();
          console.log('[BitMask] Group key distributed to', data.peerId.slice(0, 8));
        } catch (err) {
          console.error('[BitMask] Failed to distribute group key:', err);
        }
      }
    });

    // ── Group: Peer Left ──
    BitMaskSocket.on('onPeerLeft', (data) => {
      if (!isGroupChat || data.roomId !== currentRoomId) return;

      const departingLabel = getPeerDisplayName(data.peerId, true);
      groupMembers.delete(data.peerId);
      peerNicknames.delete(data.peerId);
      typingPeers.delete(data.peerId);
      updateTypingIndicator();
      updateMemberCount(data.memberCount);
      updateRoomControlsUI();
      renderMembersList();
      addSystemMessage(`${departingLabel} left the room.`);
      BitMaskSound.playDisconnect();
    });

    // ── Group: Receive Group Key ──
    BitMaskSocket.on('onGroupKey', async (data) => {
      if (data.roomId !== currentRoomId) return;
      try {
        const hostPubKey = await BitMaskCrypto.importPublicKey(data.fromPublicKey);
        const pairwiseKey = await BitMaskCrypto.deriveSharedKey(keyPair.privateKey, hostPubKey);
        const rawKeyBase64 = await BitMaskCrypto.decrypt(pairwiseKey, data.encryptedKey, data.nonce);
        groupKey = await BitMaskCrypto.importRawKey(rawKeyBase64);
        await updateChatSafetyStrip();
        addSystemMessage('Encrypted group session established.');
        broadcastProfileNickname();
        console.log('[BitMask] Group key received from host');
      } catch (err) {
        console.error('[BitMask] Failed to decrypt group key:', err);
        showToast('Failed to establish group encryption.', 'error');
      }
    });

    // ── Group: Host Changed ──
    BitMaskSocket.on('onHostChanged', (data) => {
      if (data.roomId !== currentRoomId) return;
      roomHostPeerId = data.newHost;
      isHost = (roomHostPeerId === peerId);
      updateRoomControlsUI();
      renderMembersList();
      if (isHost) {
        addSystemMessage('You are now the room host.');
      }
    });

    // ── Group: Room Closed / Member Removed ──
    BitMaskSocket.on('onRoomClosed', (data) => {
      if (!isGroupChat || data.roomId !== currentRoomId) return;
      closeModal('room-controls-modal');
      destroyAllMessages();
      switchToLanding();
      resetChatState();
      showToast('The room was closed by the host.', 'info');
    });

    BitMaskSocket.on('onRoomMemberRemoved', (data) => {
      if (!isGroupChat || data.roomId !== currentRoomId || data.peerId !== peerId) return;
      closeModal('members-modal');
      closeModal('room-controls-modal');
      destroyAllMessages();
      switchToLanding();
      resetChatState();
      showToast('You were removed from the room by the host.', 'warning');
    });

    // ── Incoming Message ──
    BitMaskSocket.on('onMessage', async (msg) => {
      const key = isGroupChat ? groupKey : sharedKey;
      if (!key) return;
      try {
        const plaintext = await BitMaskCrypto.decrypt(key, msg.cipher, msg.nonce);
        BitMaskSocket.ackMessage(msg.id);
        const payload = decodeMessagePayload(plaintext);
        if (payload.kind === 'reaction') {
          applyReaction(payload.targetId, payload.label, msg.ttl, msg.from);
        } else if (payload.kind === 'profile') {
          rememberPeerNickname(msg.from, payload.nickname);
        } else {
          if (payload.senderName) rememberPeerNickname(msg.from, payload.senderName);
          renderMessage(msg.id, payload.text, 'incoming', msg.ttl, isGroupChat ? msg.from : null, payload.replyTo);
          BitMaskSound.playIncoming();
        }
      } catch (err) {
        console.error('Decryption failed:', err);
        renderMessage(msg.id, '[Decryption failed]', 'incoming error', msg.ttl, isGroupChat ? msg.from : null);
      }
    });

    BitMaskSocket.on('onFileStart', (data) => {
      const metadata = normalizeFileMetadata(data.metadata);
      const chunkCount = Number(data.chunkCount);
      if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 128) return;
      const progress = createIncomingTransferProgress(metadata, chunkCount);
      const transferTtl = Number(data.ttl) > 0 ? Number(data.ttl) : 86400000;
      const timeoutId = transferTtl > 0 ? setTimeout(() => {
        removeTransferProgress(progress);
        incomingFileTransfers.delete(data.id);
        addSystemMessage(`Timed out receiving ${metadata.name}.`);
      }, transferTtl) : null;
      incomingFileTransfers.set(data.id, {
        metadata,
        ttl: data.ttl,
        from: data.from,
        chunkCount,
        chunks: new Array(chunkCount),
        received: 0,
        timeoutId,
        progress,
      });
    });

    BitMaskSocket.on('onFileChunk', (data) => {
      const transfer = incomingFileTransfers.get(data.id);
      if (!transfer || !Number.isInteger(Number(data.index))) return;
      const index = Number(data.index);
      if (index < 0 || index >= transfer.chunkCount || transfer.chunks[index]) return;
      transfer.chunks[index] = { cipher: data.cipher, nonce: data.nonce };
      transfer.received += 1;
      updateTransferProgress(transfer.progress, transfer.received / transfer.chunkCount * 100, `Receiving encrypted media · ${transfer.received}/${transfer.chunkCount}`);
    });

    BitMaskSocket.on('onFileComplete', async (data) => {
      const transfer = incomingFileTransfers.get(data.id);
      if (!transfer) return;
      clearTimeout(transfer.timeoutId);
      incomingFileTransfers.delete(data.id);
      removeTransferProgress(transfer.progress);

      const key = isGroupChat ? groupKey : sharedKey;
      if (!key || transfer.received !== transfer.chunkCount || transfer.chunks.some(chunk => !chunk)) {
        addSystemMessage('Encrypted media arrived incomplete and was discarded.');
        return;
      }

      try {
        const decrypted = await BitMaskCrypto.decryptFileChunks(key, transfer.chunks);
        const blob = new Blob([decrypted], { type: transfer.metadata.mimeType });
        const url = URL.createObjectURL(blob);
        renderFileMessage(data.id, transfer.metadata, url, 'incoming', transfer.ttl, isGroupChat ? transfer.from : null);
        BitMaskSound.playIncoming();
      } catch (err) {
        console.error('Chunked file decryption failed:', err);
        addSystemMessage('Failed to decrypt incoming media.');
      }
    });

    BitMaskSocket.on('onFileCancelled', (data) => {
      const transfer = incomingFileTransfers.get(data.id);
      if (!transfer) return;
      clearTimeout(transfer.timeoutId);
      incomingFileTransfers.delete(data.id);
      removeTransferProgress(transfer.progress);
      addSystemMessage(`Transfer cancelled: ${transfer.metadata.name}`);
    });

    // ── Incoming File ──
    BitMaskSocket.on('onFile', async (data) => {
      const key = isGroupChat ? groupKey : sharedKey;
      if (!key) return;
      try {
        const decrypted = await BitMaskCrypto.decryptFile(key, data.cipher, data.nonce);
        const metadata = normalizeFileMetadata(data.metadata);
        const mime = metadata.mimeType || 'application/octet-stream';
        const blob = new Blob([decrypted], { type: mime });
        const url = URL.createObjectURL(blob);
        renderFileMessage(data.id, metadata, url, 'incoming', data.ttl, isGroupChat ? data.from : null);
        BitMaskSound.playIncoming();
      } catch (err) {
        console.error('File decryption failed:', err);
        addSystemMessage('Failed to decrypt incoming file.');
      }
    });

    // ── Typing Indicator ──
    BitMaskSocket.on('onTyping', ({ peerId: typerId, isTyping }) => {
      if (isGroupChat) {
        if (isTyping) typingPeers.add(typerId);
        else typingPeers.delete(typerId);
        updateTypingIndicator();
      } else {
        const indicator = $('#typing-indicator');
        if (isTyping) {
          indicator.classList.add('visible');
        } else {
          indicator.classList.remove('visible');
        }
      }
    });

    BitMaskSocket.on('onError', (msg) => {
      showToast(msg, 'error');
    });

    // ── Call Signaling Relay ──
    BitMaskSocket.on('onCallSignal', ({ roomId, fromPeerId, signal }) => {
      if (signal.type === 'offer-request') {
        window.BitMaskCall.handleIncomingCallRequest(roomId, fromPeerId, signal);
      } else {
        window.BitMaskCall.handleIncomingSignal(fromPeerId, signal);
      }
    });
  }

  async function restoreActiveSession() {
    if (reconnectInProgress || !currentRoomId) return;
    reconnectInProgress = true;

    try {
      if (isGroupChat && roomCode) {
        const res = await BitMaskSocket.joinRoom(roomCode);
        currentRoomId = res.roomId;
        roomHostPeerId = res.host;
        isHost = roomHostPeerId === peerId;
        groupMembers.clear();
        for (const member of res.members || []) {
          groupMembers.set(member.peerId, { publicKey: member.publicKey });
        }
        groupMembers.set(peerId, { publicKey: publicKeyBase64 });
        updateMemberCount(groupMembers.size);
        updateChatSessionStatus('online');
        await updateChatSafetyStrip();
        addSystemMessage('Secure group connection restored.');
      } else if (connectedPeerId) {
        const res = await BitMaskSocket.connectToPeer(connectedPeerId);
        const peerPubKey = await BitMaskCrypto.importPublicKey(res.peerPublicKey);
        sharedKey = await BitMaskCrypto.deriveSharedKey(keyPair.privateKey, peerPubKey);
        currentRoomId = res.roomId;
        connectedPeerPublicKey = res.peerPublicKey;
        updateChatSessionStatus('online');
        await updateChatSafetyStrip();
        broadcastProfileNickname();
        addSystemMessage('Secure direct connection restored.');
      }
      updateRetryButtons(false);
    } catch (err) {
      updateStatus('offline');
      updateChatSessionStatus('offline');
      updateRetryButtons(true);
      showToast(`Session restore failed: ${err.message}`, 'warning');
    } finally {
      reconnectInProgress = false;
    }
  }

  // ══════════════════════════════════════════════════════════
  //  UI EVENT HANDLERS
  // ══════════════════════════════════════════════════════════

  function setupUIHandlers() {
    const on = (sel, event, handler) => $(sel)?.addEventListener(event, handler);
    // ── Copy Peer ID ──
    on('#copy-id-btn', 'click', async () => {
      const btn = $('#copy-id-btn');
      const label = btn?.querySelector('.copy-btn-text');
      const copied = await writeClipboardText(peerId);
      if (!copied) {
        showToast('Clipboard access was unavailable.', 'error');
        return;
      }
      showToast('Peer ID copied!', 'success');
      if (!btn) return;
      btn.classList.add('is-copied');
      if (label) label.textContent = 'Copied';
      setTimeout(() => {
        btn.classList.remove('is-copied');
        if (label) label.textContent = 'Copy ID';
      }, 1500);
    });

    // ── Expiring one-time peer QR invite ──
    $('#qr-btn').addEventListener('click', async () => {
      $('#qr-peer-id').textContent = formatPeerId(peerId);
      $('#qr-container').innerHTML = '<span class="qr-loading-label">Creating secure invite…</span>';
      $('#qr-expiry-status').textContent = 'Creating secure invite…';
      openModal('qr-modal');
      await renderPeerInviteQr(Number($('#qr-expiry-select').value) || 300000);
    });

    $('#qr-expiry-select').addEventListener('change', () => {
      if (!$('#qr-modal').classList.contains('hidden')) {
        renderPeerInviteQr(Number($('#qr-expiry-select').value) || 300000);
      }
    });

    $('#qr-refresh-btn').addEventListener('click', () => {
      renderPeerInviteQr(Number($('#qr-expiry-select').value) || 300000);
    });

    // ── QR invite link copy ──
    $('#qr-copy-btn').addEventListener('click', async () => {
      if (!qrInvitePayload) {
        showToast('Create a QR invite first.', 'warning');
        return;
      }
      await copyText(buildInviteUrl(qrInvitePayload), $('#qr-copy-btn'), 'Copy invite link');
    });

    $('#qr-download-btn').addEventListener('click', () => {
      downloadQrPng(qrInvitePayload, `bitmask-peer-invite-${peerId}.png`);
    });

    // ── QR scanner ──
    $('#scan-qr-btn').addEventListener('click', () => {
      openQrScanner();
    });

    // ── Connection retry ──
    ['#retry-connection-btn', '#chat-retry-btn'].forEach(selector => {
      $(selector).addEventListener('click', () => {
        updateStatus('reconnecting');
        updateChatSessionStatus('reconnecting');
        updateRetryButtons(true);
        BitMaskSocket.reconnect();
      });
    });

    // ── Nickname Editor & Randomizer ──
    const commitNickname = (rawVal) => {
      const normalized = BitMaskIdentity.normalizeNickname(rawVal);
      if (!normalized) {
        nickname = BitMaskIdentity.generateRandomNickname();
      } else {
        nickname = normalized;
      }
      BitMaskIdentity.saveNickname(nickname);
      syncNicknameInput();
      broadcastProfileNickname();
      renderMembersList();
    };

    on('#nickname-input', 'change', (e) => {
      commitNickname(e.target.value);
      showToast(`Nickname set to ${nickname}.`, 'success');
    });

    on('#nickname-input', 'keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.target.blur();
      } else if (e.key === 'Escape') {
        syncNicknameInput();
        e.target.blur();
      }
    });

    on('#nickname-randomize-btn', 'click', () => {
      let next = BitMaskIdentity.generateRandomNickname();
      if (next === nickname) next = BitMaskIdentity.generateRandomNickname();
      nickname = BitMaskIdentity.saveNickname(next) || next;
      syncNicknameInput();
      broadcastProfileNickname();
      renderMembersList();
      showToast(`Nickname rolled: ${nickname}`, 'info');
    });

    // ── Sound Toggle ──
    on('#sound-toggle-btn', 'click', () => {
      const enabled = BitMaskSound.isEnabled();
      BitMaskSound.setEnabled(!enabled);
      syncSoundToggle();
      showToast(enabled ? 'Sounds off' : 'Sounds on', 'info');
    });

    // ── Remember Me Toggle ──
    on('#remember-me-toggle', 'change', async (e) => {
      if (e.target.checked) {
        await BitMaskIdentity.enablePersistence(peerId, keyPair, publicKeyBase64);
        showToast('Identity will persist across sessions.', 'success');
      } else {
        BitMaskIdentity.disablePersistence(peerId, keyPair, publicKeyBase64);
        showToast('Identity will be forgotten when you close the tab.', 'info');
      }
      syncIdentityModeChip();
    });

    // ── Connect to peer (1:1) ──
    $('#connect-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('#target-peer-input');
      const targetId = input.value.replace(/[\s\-·]/g, '').toUpperCase();

      if (targetId.length !== 16) {
        showToast('Peer ID must be 16 characters.', 'error');
        return;
      }

      if (targetId === peerId) {
        showToast('You cannot connect to yourself.', 'error');
        return;
      }

      const btn = $('#connect-btn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Connecting...';
      const inviteToken = pendingInviteToken;
      pendingInviteToken = null;

      try {
        const res = await BitMaskSocket.connectToPeer(targetId, inviteToken);
        const peerPubKey = await BitMaskCrypto.importPublicKey(res.peerPublicKey);
        sharedKey = await BitMaskCrypto.deriveSharedKey(keyPair.privateKey, peerPubKey);
        currentRoomId = res.roomId;
        connectedPeerId = targetId;
        connectedPeerPublicKey = res.peerPublicKey;
        isGroupChat = false;
        hideInviteQrModals();
        switchToChat(targetId);
        broadcastProfileNickname();
        BitMaskSound.playConnect();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = 'Connect';
      }
    });

    // ── Create Group Room ──
    $('#create-group-btn').addEventListener('click', async () => {
      const btn = $('#create-group-btn');
      btn.disabled = true;

      try {
        // Generate group encryption key
        groupKey = await BitMaskCrypto.generateGroupKey();
        const res = await BitMaskSocket.createRoom();
        currentRoomId = res.roomId;
        roomCode = res.roomCode;
        isGroupChat = true;
        isHost = true;
        roomHostPeerId = peerId;
        groupMembers.clear();
        groupMembers.set(peerId, { publicKey: publicKeyBase64 });

        // Show room created modal
        $('#room-code-display').textContent = roomCode;
        openModal('room-created-modal');
        await renderRoomInviteQr(600000);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    // ── Enter Room (from created modal) ──
    $('#enter-room-btn').addEventListener('click', () => {
      closeModal('room-created-modal');
      switchToGroupChat();
    });

    // ── Copy Room Code (modal) ──
    $('#copy-room-code-modal-btn').addEventListener('click', () => {
      if (roomCode) {
        copyText(roomCode, $('#copy-room-code-modal-btn'), 'Copy Code');
      }
    });

    $('#copy-room-invite-btn').addEventListener('click', () => {
      if (!roomInvitePayload) {
        showToast('Create a room invite first.', 'warning');
        return;
      }
      copyText(buildInviteUrl(roomInvitePayload), $('#copy-room-invite-btn'), 'Copy invite link');
    });

    $('#download-room-invite-btn').addEventListener('click', () => {
      downloadQrPng(roomInvitePayload, `bitmask-room-invite-${roomCode || 'room'}.png`);
    });

    $('#refresh-room-invite-btn').addEventListener('click', () => {
      renderRoomInviteQr(600000);
    });

    // ── Join Group Room ──
    $('#join-group-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('#room-code-input');
      const code = input.value.trim().toUpperCase();

      if (code.length !== 6) {
        showToast('Room code must be 6 characters.', 'error');
        return;
      }

      const btn = $('#join-group-btn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Joining...';
      const inviteToken = pendingInviteToken;
      pendingInviteToken = null;

      try {
        const res = await BitMaskSocket.joinRoom(code, inviteToken);
        currentRoomId = res.roomId;
        roomCode = res.roomCode;
        isGroupChat = true;
        roomHostPeerId = res.host;
        isHost = roomHostPeerId === peerId;
        groupMembers.clear();

        // Store existing members
        for (const m of res.members) {
          groupMembers.set(m.peerId, { publicKey: m.publicKey });
        }
        groupMembers.set(peerId, { publicKey: publicKeyBase64 });

        hideInviteQrModals();
        switchToGroupChat();
        BitMaskSound.playConnect();
        showToast('Joined group room!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = 'Join';
      }
    });

    // ── Send message ──
    $('#chat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('#message-input');
      const text = input.value.trim();
      if (!text || !currentRoomId) return;

      const key = isGroupChat ? groupKey : sharedKey;
      if (!key) {
        showToast('Encryption key not ready. Wait a moment.', 'warning');
        return;
      }

      input.value = '';
      input.style.height = 'auto';
      input.focus();
      cancelTyping();

      try {
        const payload = {
          kind: 'text',
          text,
          senderName: nickname,
          replyTo: replyTarget ? {
            id: replyTarget.id,
            preview: replyTarget.preview,
          } : null,
        };
        const { cipher, nonce } = await BitMaskCrypto.encrypt(key, JSON.stringify(payload));
        const res = await BitMaskSocket.sendMessage(currentRoomId, cipher, nonce, messageTTL);
        renderMessage(res.msgId, text, 'outgoing', messageTTL, null, payload.replyTo);
        clearReplyTarget();
        BitMaskSound.playOutgoing();
      } catch (err) {
        showToast('Failed to send: ' + err.message, 'error');
      }
    });

    $('#cancel-reply-btn').addEventListener('click', clearReplyTarget);
    setupMessageSwipeToReply();

    on('#chat-safety-strip', 'click', () => {
      const sequence = $('#chat-safety-emojis')?.textContent?.trim();
      if (!sequence) return;
      showToast(`Key check (${sequence}): compare aloud on a call to verify zero interception.`, 'success');
    });

    // ── Room details (group mode) ──
    $('#chat-details-btn').addEventListener('click', () => {
      if (!isGroupChat) return;
      updateRoomControlsUI();
      openModal('room-controls-modal');
    });

    $('#messages-container').addEventListener('click', (event) => {
      const action = event.target.closest('[data-message-action]');
      if (!action) return;
      const messageId = action.closest('.message')?.dataset.messageId;
      if (!messageId) return;

      if (action.dataset.messageAction === 'reply') {
        beginReply(messageId);
      } else if (action.dataset.messageAction === 'copy') {
        copyMessageText(messageId, action);
      } else if (action.dataset.messageAction === 'reaction') {
        sendReaction(messageId, action.dataset.reaction);
      }
    });

    // ── Keyboard & Typing indicator ──
    $('#message-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('#chat-form').dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });

    $('#message-input').addEventListener('input', () => {
      autoResizeInput();
      if (!currentRoomId) return;
      if (!isTypingSent) {
        BitMaskSocket.sendTyping(currentRoomId, true);
        isTypingSent = true;
      }
      clearTimeout(typingTimeout);
      typingTimeout = setTimeout(cancelTyping, 2000);
    });

    // ── Self-destruct interval dropdown ──
    setupTtlSelector();

    // ── Leave / Disconnect ──
    $('#leave-btn').addEventListener('click', () => {
      if (currentRoomId) {
        BitMaskSocket.leaveRoom(currentRoomId);
        destroyAllMessages();
        switchToLanding();
        resetChatState();
      }
    });

    // ── Copy Room Code & Invite Link (chat header) ──
    $('#copy-room-code-btn').addEventListener('click', async () => {
      if (roomCode) {
        const inviteUrl = `${window.location.origin}/#room=${roomCode}`;
        const copied = await writeClipboardText(inviteUrl);
        showToast(
          copied ? 'Shareable room link copied to clipboard!' : 'Clipboard access was unavailable.',
          copied ? 'success' : 'error'
        );
      }
    });

    // ── Panic Button ──
    $('#panic-btn').addEventListener('click', () => {
      if (confirm('Emergency wipe: erase keys, storage, and exit immediately?')) {
        BitMaskPanic.trigger();
      }
    });

    // ── Stealth Blur (Focus Loss Protection) ──
    window.addEventListener('blur', () => {
      const container = $('#messages-container');
      if (container) container.classList.add('stealth-blur');
    });

    window.addEventListener('focus', () => {
      const container = $('#messages-container');
      if (container) container.classList.remove('stealth-blur');
    });

    // ── View Members ──
    $('#member-count-btn').addEventListener('click', () => {
      renderMembersList();
      openModal('members-modal');
    });

    $('#copy-room-details-btn').addEventListener('click', () => {
      if (!roomCode) return;
      const inviteUrl = `${window.location.origin}/#room=${roomCode}`;
      copyText(inviteUrl, $('#copy-room-details-btn'), 'Copy room link');
    });

    $('#room-leave-btn').addEventListener('click', () => leaveCurrentRoom());
    $('#room-close-btn').addEventListener('click', async () => {
      if (!isGroupChat || !isHost || !currentRoomId) return;
      if (!confirm('Close this room for everyone?')) return;
      try {
        await BitMaskSocket.closeRoom(currentRoomId);
        closeModal('room-controls-modal');
        destroyAllMessages();
        switchToLanding();
        resetChatState();
        showToast('Room closed.', 'success');
      } catch (err) {
        showToast(`Could not close room: ${err.message}`, 'error');
      }
    });

    // ── New Identity ──
    on('#new-identity-btn', 'click', async () => {
      BitMaskIdentity.clear();
      await generateNewIdentity(true);
      syncRememberMeToggle();
    });

    // ── E2EE WebRTC Voice & Video Call Handlers ──
    $('#audio-call-btn').addEventListener('click', () => {
      if (currentRoomId && connectedPeerId) {
        window.BitMaskCall.startCall(currentRoomId, connectedPeerId, 'voice');
      }
    });

    $('#video-call-btn').addEventListener('click', () => {
      if (currentRoomId && connectedPeerId) {
        window.BitMaskCall.startCall(currentRoomId, connectedPeerId, 'video');
      }
    });

    $('#incoming-accept-btn').addEventListener('click', () => {
      window.BitMaskCall.acceptIncomingCall();
    });

    $('#incoming-reject-btn').addEventListener('click', () => {
      window.BitMaskCall.rejectIncomingCall();
    });

    $('#call-mute-audio-btn').addEventListener('click', () => {
      window.BitMaskCall.toggleMute();
    });

    $('#call-toggle-video-btn').addEventListener('click', () => {
      window.BitMaskCall.toggleCamera();
    });

    $('#call-hangup-btn').addEventListener('click', () => {
      window.BitMaskCall.hangup();
    });

    $('#call-diagnostics-btn').addEventListener('click', () => {
      window.BitMaskCall.toggleDiagnostics();
    });
  }

  async function renderPeerInviteQr(ttlMs) {
    try {
      const invite = await BitMaskSocket.createInvite('peer', { ttlMs });
      qrInviteToken = invite.token;
      qrInvitePayload = invite.payload;
      qrInviteExpiresAt = invite.expiresAt;
      $('#qr-container').innerHTML = BitMaskQR.toSVG(invite.payload, {
        size: 360,
        margin: 4,
        darkColor: '#1f1b16',
        lightColor: '#fcfbf8',
      });
      $('#qr-peer-id').textContent = formatPeerId(peerId);
      startInviteExpiryTimer('qr', invite.expiresAt);
    } catch (err) {
      qrInviteToken = null;
      qrInvitePayload = null;
      qrInviteExpiresAt = null;
      $('#qr-container').innerHTML = '<span class="qr-loading-label">Secure invite unavailable</span>';
      $('#qr-expiry-status').textContent = err.message;
      showToast(`Could not create QR invite: ${err.message}`, 'error');
    }
  }

  async function renderRoomInviteQr(ttlMs) {
    if (!currentRoomId || !roomCode) return;
    try {
      const invite = await BitMaskSocket.createInvite('room', { roomId: currentRoomId, ttlMs });
      roomInviteToken = invite.token;
      roomInvitePayload = invite.payload;
      roomInviteExpiresAt = invite.expiresAt;
      $('#room-invite-qr-container').innerHTML = BitMaskQR.toSVG(invite.payload, {
        size: 180,
        margin: 4,
        darkColor: '#1f1b16',
        lightColor: '#fcfbf8',
      });
      startInviteExpiryTimer('room', invite.expiresAt);
    } catch (err) {
      roomInviteToken = null;
      roomInvitePayload = null;
      roomInviteExpiresAt = null;
      $('#room-invite-qr-container').innerHTML = '<span class="qr-loading-label">Room invite unavailable</span>';
      $('#room-invite-expiry-status').textContent = err.message;
      showToast(`Could not create room QR invite: ${err.message}`, 'error');
    }
  }

  function startInviteExpiryTimer(kind, expiresAt) {
    stopInviteExpiryTimer();
    const update = () => {
      const remaining = Number(expiresAt) - Date.now();
      const status = kind === 'room' ? $('#room-invite-expiry-status') : $('#qr-expiry-status');
      if (!status) return;
      if (remaining <= 0) {
        status.textContent = 'Expired — create a new one-time invite.';
        if (kind === 'room') {
          roomInviteToken = null;
          roomInvitePayload = null;
        } else {
          qrInviteToken = null;
          qrInvitePayload = null;
        }
        stopInviteExpiryTimer();
        return;
      }
      status.textContent = `One-time invite · expires in ${formatCountdown(remaining)}`;
    };
    update();
    inviteExpiryTimer = setInterval(update, 1000);
  }

  function stopInviteExpiryTimer() {
    if (inviteExpiryTimer) clearInterval(inviteExpiryTimer);
    inviteExpiryTimer = null;
  }

  function buildInviteUrl(payload) {
    return `${window.location.origin}/#invite=${payload}`;
  }

  async function writeClipboardText(value) {
    if (!value) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // Fall back to legacy selection copy (important on non-HTTPS Android LAN URLs).
    }

    const helper = document.createElement('textarea');
    helper.value = String(value);
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.top = '-9999px';
    helper.style.left = '-9999px';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    helper.setSelectionRange(0, helper.value.length);
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    helper.remove();
    return copied;
  }

  async function copyText(value, button, defaultLabel) {
    if (!value) {
      showToast('Nothing to copy yet.', 'warning');
      return;
    }
    const copied = await writeClipboardText(value);
    if (!copied) {
      showToast('Clipboard access was unavailable.', 'error');
      return;
    }
    if (button) {
      button.textContent = 'Copied!';
      setTimeout(() => { button.textContent = defaultLabel; }, 1500);
    }
    showToast('Copied to clipboard.', 'success');
  }

  function downloadQrPng(payload, filename) {
    if (!payload) {
      showToast('Create a QR invite first.', 'warning');
      return;
    }
    const canvas = document.createElement('canvas');
    try {
      BitMaskQR.toCanvas(payload, canvas, {
        size: 720,
        margin: 18,
        darkColor: '#1f1b16',
        lightColor: '#fcfbf8',
      });
      canvas.toBlob((blob) => {
        if (!blob) {
          showToast('Could not create the QR image.', 'error');
          return;
        }
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        showToast('QR image downloaded.', 'success');
      }, 'image/png');
    } catch (err) {
      showToast(`Could not create QR image: ${err.message}`, 'error');
    }
  }

  function updateRetryButtons(visible) {
    ['#retry-connection-btn', '#chat-retry-btn'].forEach(selector => {
      $(selector)?.classList.toggle('hidden', !visible);
    });
  }

  // ══════════════════════════════════════════════════════════
  //  MODAL HANDLERS (Export / Import / Lock)
  // ══════════════════════════════════════════════════════════

  function setupModalHandlers() {
    // ── Close modals via backdrop / X button ──
    $$('.modal-backdrop').forEach(bd => {
      bd.addEventListener('click', () => {
        const modal = bd.closest('.modal');
        if (modal?.id === 'media-preview-modal') closeMediaPreview();
        else if (modal?.id === 'qr-scanner-modal') closeQrScannerModal();
        else if (modal) closeModal(modal.id);
      });
    });
    $$('.modal-close-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const modal = btn.closest('.modal');
        if (modal?.id === 'media-preview-modal') closeMediaPreview();
        else if (modal?.id === 'qr-scanner-modal') closeQrScannerModal();
        else if (modal) closeModal(modal.id);
      });
    });
    $('#install-modal .install-modal-dismiss')?.addEventListener('click', () => {
      closeModal('install-modal');
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const mediaPreview = $('#media-preview-modal');
      if (mediaPreview && !mediaPreview.classList.contains('hidden')) {
        closeMediaPreview();
        return;
      }
      const scanner = $('#qr-scanner-modal');
      if (scanner && !scanner.classList.contains('hidden')) {
        closeQrScannerModal();
        return;
      }
      const openModalEl = $('.modal:not(.hidden)');
      if (openModalEl) closeModal(openModalEl.id);
    });

    // ── Open Export Modal ──
    $('#export-id-btn').addEventListener('click', () => {
      $('#export-passphrase').value = '';
      $('#export-passphrase-confirm').value = '';
      openModal('export-modal');
    });

    // ── Export Identity ──
    $('#export-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pass = $('#export-passphrase').value;
      const confirm = $('#export-passphrase-confirm').value;

      if (pass && pass !== confirm) {
        showToast('Passphrases do not match.', 'error');
        return;
      }

      try {
        const exported = await BitMaskIdentity.exportIdentity(peerId, keyPair, publicKeyBase64, pass || null, nickname);
        BitMaskIdentity.downloadBlob(exported, `bitmask-identity-${peerId}.bitmask`);
        closeModal('export-modal');
        showToast('Identity exported!', 'success');
      } catch (err) {
        showToast('Export failed: ' + err.message, 'error');
      }
    });

    // ── Open Import Modal ──
    $('#import-id-btn').addEventListener('click', () => {
      $('#import-passphrase').value = '';
      importFileData = null;
      const submitBtn = $('#import-form').querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      const zone = $('#import-drop-zone');
      zone.classList.remove('has-file');
      zone.querySelector('span').textContent = 'Drop .bitmask file here or click to browse';
      openModal('import-modal');
    });

    // ── File drop zone ──
    let importFileData = null;

    const dropZone = $('#import-drop-zone');
    const fileInput = $('#import-file-input');

    dropZone.addEventListener('click', () => fileInput.click());

    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('dragover');
    });
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      if (e.dataTransfer.files.length) handleImportFile(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files.length) handleImportFile(fileInput.files[0]);
    });

    function handleImportFile(file) {
      const reader = new FileReader();
      reader.onload = () => {
        importFileData = reader.result;
        dropZone.classList.add('has-file');
        dropZone.querySelector('span').textContent = file.name;
        const submitBtn = $('#import-form').querySelector('button[type="submit"]');
        submitBtn.disabled = false;
      };
      reader.readAsText(file);
    }

    // ── Import Identity ──
    $('#import-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!importFileData) return;

      const pass = $('#import-passphrase').value || null;

      try {
        const identity = await BitMaskIdentity.importIdentity(importFileData, pass);
        peerId = identity.peerId;
        nickname = identity.nickname || BitMaskIdentity.generateRandomNickname();
        keyPair = identity.keyPair;
        publicKeyBase64 = identity.publicKeyBase64;

        // Save & re-register
        nickname = await BitMaskIdentity.save(peerId, keyPair, publicKeyBase64, nickname);
        updatePeerIdDisplay();
        await BitMaskSocket.register(peerId, publicKeyBase64);

        closeModal('import-modal');
        showToast('Identity imported!', 'success');
      } catch (err) {
        showToast('Import failed: ' + err.message, 'error');
      }
    });

    // ── Open Lock Modal ──
    $('#lock-id-btn').addEventListener('click', () => {
      if (BitMaskIdentity.isLocked()) {
        // Offer to remove lock
        BitMaskIdentity.removeLock();
        showToast('Passphrase lock removed.', 'info');
        return;
      }
      if (!BitMaskIdentity.isPersistent()) {
        showToast('Enable "Remember Identity" first to use passphrase lock.', 'warning');
        return;
      }
      $('#lock-passphrase').value = '';
      $('#lock-passphrase-confirm').value = '';
      openModal('lock-modal');
    });

    // ── Lock Identity ──
    $('#lock-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pass = $('#lock-passphrase').value;
      const confirm = $('#lock-passphrase-confirm').value;

      if (!pass || pass.length < 4) {
        showToast('Passphrase must be at least 4 characters.', 'error');
        return;
      }
      if (pass !== confirm) {
        showToast('Passphrases do not match.', 'error');
        return;
      }

      try {
        await BitMaskIdentity.lockWithPassphrase(peerId, keyPair, publicKeyBase64, pass, nickname);
        closeModal('lock-modal');
        showToast('Identity locked with passphrase!', 'success');
      } catch (err) {
        showToast('Failed to lock: ' + err.message, 'error');
      }
    });
  }

  // ══════════════════════════════════════════════════════════
  //  FILE SHARING HANDLERS
  // ══════════════════════════════════════════════════════════

  function createTransferProgressCard(title, incoming = false) {
    const el = addSystemMessage('');
    el.classList.add('transfer-progress-card', incoming ? 'incoming-transfer' : 'outgoing-transfer');

    const heading = document.createElement('div');
    heading.className = 'transfer-progress-heading';
    heading.textContent = title;

    const progress = document.createElement('progress');
    progress.className = 'transfer-progress-bar';
    progress.max = 100;
    progress.value = 0;

    const status = document.createElement('span');
    status.className = 'transfer-progress-status';
    status.textContent = incoming ? 'Preparing encrypted media…' : 'Preparing…';

    const actions = document.createElement('div');
    actions.className = 'transfer-progress-actions';

    el.append(heading, progress, status, actions);
    return { el, progress, status, actions };
  }

  function createIncomingTransferProgress(metadata, chunkCount) {
    const card = createTransferProgressCard(`Receiving ${metadata.name}`, true);
    updateTransferProgress(card, 0, `Receiving encrypted media · 0/${chunkCount}`);
    return card;
  }

  function updateTransferProgress(card, percent, statusText) {
    if (!card) return;
    card.progress.value = Math.max(0, Math.min(100, Number(percent) || 0));
    if (statusText) card.status.textContent = statusText;
  }

  function removeTransferProgress(card) {
    if (card?.el?.parentNode) card.el.remove();
  }

  function markTransferCancelled(card) {
    if (!card) return;
    card.el.classList.add('cancelled');
    card.status.textContent = 'Transfer cancelled.';
    card.actions.replaceChildren();
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'message-action';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => removeTransferProgress(card));
    card.actions.appendChild(dismiss);
  }

  function markTransferFailed(card, message, retry) {
    if (!card) return;
    card.el.classList.add('failed');
    card.status.textContent = message;
    card.actions.replaceChildren();
    const retryButton = document.createElement('button');
    retryButton.type = 'button';
    retryButton.className = 'message-action';
    retryButton.textContent = 'Retry';
    retryButton.addEventListener('click', retry);
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'message-action';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => removeTransferProgress(card));
    card.actions.append(retryButton, dismiss);
  }

  function setupFileHandlers() {
    const fileInput = $('#file-input');
    const attachBtn = $('#file-attach-btn');
    const chatForm = $('#chat-form');
    const messageInput = $('#message-input');
    const MAX_SIZE = 25 * 1024 * 1024;
    const MAX_SOURCE_SIZE = 50 * 1024 * 1024;
    const CHUNK_SIZE = 512 * 1024;

    attachBtn.addEventListener('click', () => {
      const key = isGroupChat ? groupKey : sharedKey;
      if (!key || !currentRoomId) {
        showToast('Connect to a peer first.', 'warning');
        return;
      }
      fileInput.click();
    });

    // ── View Once Toggle Button ──
    $('#view-once-btn').addEventListener('click', () => {
      isViewOnceActive = !isViewOnceActive;
      $('#view-once-btn').classList.toggle('active', isViewOnceActive);
      $('#view-once-btn').setAttribute('aria-pressed', String(isViewOnceActive));
      showToast(
        isViewOnceActive ? 'View Once Mode ON (Media destroys after 1 view)' : 'View Once Mode OFF',
        isViewOnceActive ? 'info' : 'warning'
      );
    });

    async function sendFile(file, options = {}) {
      if (!file) return;

      const viewOnceRequested = options.viewOnceRequested ?? isViewOnceActive;

      if (file.size > MAX_SOURCE_SIZE) {
        showToast('File too large. Maximum source size is 50MB.', 'error');
        return;
      }

      const key = isGroupChat ? groupKey : sharedKey;
      if (!key || !currentRoomId) {
        showToast('Encryption key not ready.', 'warning');
        return;
      }

      const controller = new AbortController();
      const progress = createTransferProgressCard(`Sending ${file.name || 'file'}`);
      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'message-action';
      cancelButton.textContent = 'Cancel';
      cancelButton.addEventListener('click', () => {
        controller.abort();
        cancelButton.disabled = true;
        progress.status.textContent = 'Cancelling transfer…';
      });
      progress.actions.appendChild(cancelButton);
      let transferId = null;

      try {
        const preparedFile = await prepareFileForSending(file, (message) => {
          progress.status.textContent = message;
        });
        if (preparedFile.size > MAX_SIZE) {
          throw new Error('File is still larger than the 25MB transfer limit after optimization.');
        }
        const buffer = await preparedFile.arrayBuffer();
        const mimeType = preparedFile.type || guessMimeType(preparedFile.name);
        const canViewOnce = mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/');

        const metadata = {
          name: (preparedFile.name || 'untitled-file').slice(-120),
          mimeType,
          size: preparedFile.size,
          originalSize: file.size,
          optimized: preparedFile.size < file.size,
          viewOnce: viewOnceRequested && canViewOnce,
        };

        if (viewOnceRequested && !canViewOnce) {
          showToast('View Once is available for images, video, and audio.', 'warning');
        }

        // Reset view once mode state
          if (isViewOnceActive) {
            isViewOnceActive = false;
            $('#view-once-btn').classList.remove('active');
            $('#view-once-btn').setAttribute('aria-pressed', 'false');
          }

        progress.status.textContent = 'Encrypting media…';
        const encryptedChunks = await BitMaskCrypto.encryptFileChunks(
          key,
          buffer,
          CHUNK_SIZE,
          (completed, total) => {
            updateTransferProgress(progress, completed / total * 45, `Encrypting media · ${completed}/${total}`);
          },
          controller.signal,
        );
        const res = await BitMaskSocket.startFile(currentRoomId, metadata, messageTTL, encryptedChunks.length);
        transferId = res.msgId;
        updateTransferProgress(progress, 45, `Sending encrypted media · 0/${encryptedChunks.length}`);

        for (let index = 0; index < encryptedChunks.length; index++) {
          if (controller.signal.aborted) {
            const cancelError = new Error('File transfer cancelled.');
            cancelError.name = 'AbortError';
            throw cancelError;
          }
          await BitMaskSocket.sendFileChunk(
            currentRoomId,
            res.msgId,
            index,
            encryptedChunks[index].cipher,
            encryptedChunks[index].nonce,
          );
          updateTransferProgress(progress, 45 + ((index + 1) / encryptedChunks.length * 55), `Sending encrypted media · ${index + 1}/${encryptedChunks.length}`);
        }
        await BitMaskSocket.completeFile(currentRoomId, res.msgId);

        // Render locally
        const blob = new Blob([buffer], { type: mimeType });
        const url = URL.createObjectURL(blob);
        renderFileMessage(res.msgId, metadata, url, 'outgoing', messageTTL);
        BitMaskSound.playOutgoing();
        updateTransferProgress(progress, 100, 'Sent securely.');
        progress.actions.replaceChildren();
        setTimeout(() => removeTransferProgress(progress), 900);
      } catch (err) {
        if (transferId && controller.signal.aborted) {
          await BitMaskSocket.cancelFile(currentRoomId, transferId).catch(() => {});
        }
        if (controller.signal.aborted || err.name === 'AbortError') {
          markTransferCancelled(progress);
          return;
        }
        markTransferFailed(progress, `Transfer failed: ${err.message}`, () => {
          removeTransferProgress(progress);
          sendFile(file, { viewOnceRequested });
        });
        showToast('Failed to send file: ' + err.message, 'error');
      }
    }

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      fileInput.value = ''; // Reset so the same file can be sent again.
      await sendFile(file);
    });

    // Drop files directly on the composer.
    chatForm.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
        chatForm.classList.add('drop-ready');
      }
    });

    chatForm.addEventListener('dragleave', (event) => {
      if (!chatForm.contains(event.relatedTarget)) chatForm.classList.remove('drop-ready');
    });

    chatForm.addEventListener('drop', async (event) => {
      event.preventDefault();
      chatForm.classList.remove('drop-ready');
      const files = Array.from(event.dataTransfer?.files || []);
      for (const file of files.slice(0, 3)) await sendFile(file);
      if (files.length > 3) showToast('Only the first 3 dropped files were added.', 'info');
    });

    // Pasting a screenshot or copied image sends it as encrypted media.
    messageInput.addEventListener('paste', async (event) => {
      const image = Array.from(event.clipboardData?.files || [])
        .find(file => file.type.startsWith('image/'));
      if (!image) return;
      event.preventDefault();
      await sendFile(image);
    });
  }

  // ══════════════════════════════════════════════════════════
  //  VIEW & CHAT MANAGEMENT
  // ══════════════════════════════════════════════════════════

  function syncViewportHeight() {
    const vv = window.visualViewport;
    const height = Math.round(vv?.height || window.innerHeight);
    const offsetTop = Math.round(vv?.offsetTop || 0);
    document.documentElement.style.setProperty('--app-height', `${height}px`);
    document.documentElement.style.setProperty('--app-offset-top', `${offsetTop}px`);
  }

  function setupViewportHeightSync() {
    syncViewportHeight();
    window.addEventListener('resize', syncViewportHeight);
    window.visualViewport?.addEventListener('resize', syncViewportHeight);
    window.visualViewport?.addEventListener('scroll', syncViewportHeight);
  }

  function showView(viewId) {
    $$('.view').forEach(v => v.classList.add('hidden'));
    $(`#${viewId}`).classList.remove('hidden');
    const inChat = viewId === 'chat-view';
    document.documentElement.classList.toggle('chat-mode', inChat);
    document.body.classList.toggle('chat-mode', inChat);
    window.scrollTo(0, 0);
    syncViewportHeight();
  }

  function focusComposerOnDesktop() {
    if (window.matchMedia('(pointer: coarse)').matches) return;
    $('#message-input')?.focus();
  }

  function switchToChat(remotePeerId) {
    showView('chat-view');
    updateChatSessionStatus(BitMaskSocket.isConnected() ? 'online' : 'offline');
    messageRegistry.clear();
    clearIncomingFileTransfers();
    revokeAllMediaUrls();
    clearReplyTarget();
    // 1:1 mode
    $('#chat-direct-info').classList.remove('hidden');
    $('#chat-group-info').classList.add('hidden');
    $('#member-count-btn').classList.add('hidden');
    $('#chat-details-btn').classList.add('hidden');

    // Show Voice & Video Call Buttons
    $('#audio-call-btn').classList.remove('hidden');
    $('#video-call-btn').classList.remove('hidden');

    const peerNameEl = $('#connected-peer-name');
    const knownPeerName = peerNicknames.get(remotePeerId);
    if (peerNameEl) {
      peerNameEl.textContent = knownPeerName || '';
      peerNameEl.classList.toggle('hidden', !knownPeerName);
    }
    $('#connected-peer-id').textContent = formatPeerId(remotePeerId);
    window.BitMaskTheme?.renderPeerSeal($('#chat-peer-seal'), remotePeerId);
    updateChatSafetyStrip();
    $('#messages-container').innerHTML = `
      <div class="initial-session-banner">
        <div class="session-banner-icon">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
          </svg>
        </div>
        <div class="session-banner-title">End-to-End Encrypted Session Established</div>
        <div class="session-banner-sub">Self-destruct: <span class="ttl-tag">${formatTTL(messageTTL)}</span></div>
      </div>
    `;
    focusComposerOnDesktop();
  }

  function switchToGroupChat() {
    showView('chat-view');
    updateChatSessionStatus(BitMaskSocket.isConnected() ? 'online' : 'offline');
    messageRegistry.clear();
    clearIncomingFileTransfers();
    revokeAllMediaUrls();
    clearReplyTarget();
    // Group mode
    $('#chat-direct-info').classList.add('hidden');
    $('#chat-group-info').classList.remove('hidden');
    $('#member-count-btn').classList.remove('hidden');
    $('#chat-details-btn').classList.remove('hidden');

    // Hide Voice & Video Call Buttons
    $('#audio-call-btn').classList.add('hidden');
    $('#video-call-btn').classList.add('hidden');

    $('#group-room-code').textContent = roomCode;
    connectedPeerId = null;
    connectedPeerPublicKey = null;
    updateMemberCount(groupMembers.size);
    updateRoomControlsUI();
    updateChatSafetyStrip();
    $('#messages-container').innerHTML = `
      <div class="initial-session-banner">
        <div class="session-banner-icon">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
            <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
          </svg>
        </div>
        <div class="session-banner-title">Group Room Joined (${roomCode})</div>
        <div class="session-banner-sub">Share code <code>${roomCode}</code> to invite others · Self-destruct: <span class="ttl-tag">${formatTTL(messageTTL)}</span></div>
      </div>
    `;
    focusComposerOnDesktop();
  }

  function resetChatState() {
    window.BitMaskCall?.hangup(true);
    sharedKey = null;
    currentRoomId = null;
    connectedPeerId = null;
    connectedPeerPublicKey = null;
    peerNicknames.clear();
    isGroupChat = false;
    groupKey = null;
    updateChatSafetyStrip();
    roomCode = null;
    isHost = false;
    roomHostPeerId = null;
    groupMembers.clear();
    typingPeers.clear();
    pendingInviteToken = null;
    stopInviteExpiryTimer();
  }

  function switchToLanding() {
    showView('landing-view');
    $('#target-peer-input').value = '';
    $('#room-code-input').value = '';
    $('#typing-indicator').classList.remove('visible');
  }

  // ══════════════════════════════════════════════════════════
  //  MESSAGE RENDERING
  // ══════════════════════════════════════════════════════════

  function clearInitialBanner() {
    const banner = $('#messages-container .initial-session-banner');
    if (banner) {
      banner.remove();
    }
  }

  function clearIncomingFileTransfers() {
    incomingFileTransfers.forEach(transfer => {
      clearTimeout(transfer.timeoutId);
      removeTransferProgress(transfer.progress);
    });
    incomingFileTransfers.clear();
  }

  function rememberMediaUrl(msgId, blobUrl) {
    mediaUrls.set(msgId, blobUrl);
  }

  function forgetMediaUrl(msgId) {
    const blobUrl = mediaUrls.get(msgId);
    if (!blobUrl) return;
    if (activeViewOnceMsgId === msgId) {
      activeViewOnceCleanup = null;
      activeViewOnceMsgId = null;
      closeModal('view-once-modal');
    }
    const previewMedia = $('#media-preview-container')?.querySelector('[src]');
    if (previewMedia?.src === blobUrl) closeMediaPreview();
    URL.revokeObjectURL(blobUrl);
    mediaUrls.delete(msgId);
  }

  function revokeAllMediaUrls() {
    mediaUrls.forEach((url) => URL.revokeObjectURL(url));
    mediaUrls.clear();
    closeMediaPreview();
  }

  function openMediaPreview(metadata, blobUrl) {
    const container = $('#media-preview-container');
    const meta = $('#media-preview-meta');
    if (!container || !meta) return;

    container.innerHTML = '';
    meta.textContent = `${metadata.name} · ${formatFileSize(metadata.size)}`;

    let mediaEl;
    if (metadata.mimeType.startsWith('image/')) {
      mediaEl = document.createElement('img');
      mediaEl.alt = metadata.name;
      mediaEl.decoding = 'async';
    } else if (metadata.mimeType.startsWith('video/')) {
      mediaEl = document.createElement('video');
      mediaEl.controls = true;
      mediaEl.autoplay = true;
      mediaEl.playsInline = true;
    } else if (metadata.mimeType.startsWith('audio/')) {
      mediaEl = document.createElement('audio');
      mediaEl.controls = true;
      mediaEl.autoplay = true;
    } else {
      mediaEl = document.createElement('div');
      mediaEl.className = 'message-content';
      mediaEl.textContent = 'Preview unavailable for this file. Use Save to download it.';
    }

    if (mediaEl.tagName !== 'DIV') {
      mediaEl.src = blobUrl;
      mediaEl.addEventListener('error', () => {
        container.textContent = 'This media could not be previewed. Use Save to download it.';
      }, { once: true });
    }

    container.appendChild(mediaEl);
    openModal('media-preview-modal');
  }

  function closeMediaPreview() {
    const modal = $('#media-preview-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    $('#media-preview-container').innerHTML = '';
    $('#media-preview-meta').textContent = '';
  }

  function renderMessage(msgId, text, type, ttl, senderPeerId, replyTo = null) {
    clearInitialBanner();
    const container = $('#messages-container');
    const el = document.createElement('div');
    el.className = `message ${type}`;
    el.id = `msg-${msgId}`;
    el.dataset.messageId = msgId;

    // Show sender label in group mode for incoming messages
    if (senderPeerId && type.includes('incoming')) {
      const sender = document.createElement('div');
      sender.className = 'message-sender';
      sender.dataset.senderPeerId = senderPeerId;
      sender.textContent = getPeerDisplayName(senderPeerId, true);
      sender.dataset.color = peerColor(senderPeerId);
      el.appendChild(sender);
    }

    const content = document.createElement('div');
    content.className = 'message-content';
    content.textContent = text;

    if (replyTo?.preview) {
      el.appendChild(createReplyReference(replyTo));
    }

    const meta = createMessageMeta(ttl, type);
    el.appendChild(content);
    appendMessageActions(el, msgId, text, { copyable: true });
    el.appendChild(meta.el);

    container.appendChild(el);
    container.scrollTop = container.scrollHeight;
    messageRegistry.set(msgId, { element: el, text, type, reactions: new Map() });

    startSelfDestruct(msgId, el, meta.timerEl, meta.progressBarEl, ttl);
  }

  function renderFileMessage(msgId, metadata, blobUrl, type, ttl, senderPeerId) {
    metadata = normalizeFileMetadata(metadata);
    rememberMediaUrl(msgId, blobUrl);
    clearInitialBanner();
    const container = $('#messages-container');
    const el = document.createElement('div');
    el.className = `message ${type}`;
    el.id = `msg-${msgId}`;
    el.dataset.messageId = msgId;

    // Show sender label in group mode for incoming files
    if (senderPeerId && type.includes('incoming')) {
      const sender = document.createElement('div');
      sender.className = 'message-sender';
      sender.dataset.senderPeerId = senderPeerId;
      sender.textContent = getPeerDisplayName(senderPeerId, true);
      sender.dataset.color = peerColor(senderPeerId);
      el.appendChild(sender);
    }

    const bubble = document.createElement('div');
    bubble.className = 'file-bubble';

    // Special handling for View Once Media
    if (metadata.viewOnce) {
      const tile = document.createElement('div');
      tile.className = 'view-once-tile';
      tile.innerHTML = `
        <span class="view-once-tile-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></span>
        <span class="view-once-tile-text">Open once · ${metadata.name}</span>
      `;

      tile.addEventListener('click', () => {
        const container = $('#view-once-media-container');
        container.innerHTML = '';
        let mediaEl;
        if (metadata.mimeType.startsWith('image/')) {
          mediaEl = document.createElement('img');
          mediaEl.src = blobUrl;
          mediaEl.alt = metadata.name;
        } else if (metadata.mimeType.startsWith('video/')) {
          mediaEl = document.createElement('video');
          mediaEl.src = blobUrl;
          mediaEl.controls = true;
          mediaEl.autoplay = true;
          mediaEl.playsInline = true;
        } else if (metadata.mimeType.startsWith('audio/')) {
          mediaEl = document.createElement('audio');
          mediaEl.src = blobUrl;
          mediaEl.controls = true;
          mediaEl.autoplay = true;
        } else {
          mediaEl = document.createElement('div');
          mediaEl.textContent = `File: ${metadata.name} (${formatFileSize(metadata.size)})`;
        }
        container.appendChild(mediaEl);
        openModal('view-once-modal');

        // Mark tile as destroyed
        tile.innerHTML = '<span class="view-once-tile-text">Media opened and destroyed</span>';
        tile.style.opacity = '0.5';
        tile.style.pointerEvents = 'none';

        const closeHandler = () => {
          if (activeViewOnceCleanup !== closeHandler) return;
          activeViewOnceCleanup = null;
          activeViewOnceMsgId = null;
          forgetMediaUrl(msgId);
          container.innerHTML = '';
        };
        activeViewOnceCleanup = closeHandler;
        activeViewOnceMsgId = msgId;
        $('#view-once-modal .view-once-close-btn').addEventListener('click', closeHandler, { once: true });
        $('#view-once-modal .modal-backdrop').addEventListener('click', closeHandler, { once: true });
      });
      bubble.appendChild(tile);
    } 
    // Standard File Preview & Info
    else {
      const isImage = metadata.mimeType && metadata.mimeType.startsWith('image/');
      if (isImage) {
        const preview = document.createElement('div');
        preview.className = 'file-preview';
        preview.tabIndex = 0;
        preview.setAttribute('role', 'button');
        preview.setAttribute('aria-label', `Open image ${metadata.name}`);
        const img = document.createElement('img');
        img.src = blobUrl;
        img.alt = metadata.name;
        img.loading = 'lazy';
        img.decoding = 'async';
        const openPreview = () => openMediaPreview(metadata, blobUrl);
        preview.addEventListener('click', openPreview);
        preview.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openPreview();
          }
        });
        img.addEventListener('error', () => {
          preview.classList.add('is-broken');
          preview.textContent = 'Preview unavailable. Use Save to download the encrypted media.';
        }, { once: true });
        preview.appendChild(img);
        bubble.appendChild(preview);
      }

      const info = document.createElement('div');
      info.className = 'file-info';

      const icon = document.createElement('span');
      icon.className = 'file-info-icon';
      icon.textContent = getFileIcon(metadata.mimeType);

      const details = document.createElement('div');
      details.className = 'file-info-details';

      const name = document.createElement('div');
      name.className = 'file-info-name';
      name.title = metadata.name;
      name.textContent = metadata.name;

      const size = document.createElement('div');
      size.className = 'file-info-size';
      size.textContent = metadata.optimized
        ? `${formatFileSize(metadata.size)} · optimized locally`
        : formatFileSize(metadata.size);

      details.appendChild(name);
      details.appendChild(size);

      const dlBtn = document.createElement('button');
      dlBtn.className = 'file-download-btn';
      dlBtn.type = 'button';
      dlBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M6 1v7m0 0L3 5.5M6 8l3-2.5M1 10h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg> Save';
      dlBtn.addEventListener('click', () => {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = metadata.name;
        a.click();
      });

      info.appendChild(icon);
      info.appendChild(details);
      info.appendChild(dlBtn);
      bubble.appendChild(info);
    }

    const meta = createMessageMeta(ttl, type);
    el.appendChild(bubble);
    appendMessageActions(el, msgId, metadata.name, { copyable: false });
    el.appendChild(meta.el);

    container.appendChild(el);
    container.scrollTop = container.scrollHeight;
    messageRegistry.set(msgId, { element: el, text: metadata.name, type, reactions: new Map() });

    startSelfDestruct(msgId, el, meta.timerEl, meta.progressBarEl, ttl);
  }

  function createReplyReference(replyTo) {
    const reference = document.createElement('div');
    reference.className = 'message-reply-reference';
    const label = document.createElement('span');
    label.className = 'message-reply-label';
    label.textContent = 'Reply';
    const preview = document.createElement('span');
    preview.textContent = replyTo.preview;
    reference.append(label, preview);
    return reference;
  }

  const REACTION_OPTIONS = [
    { emoji: '👍', name: 'Like' },
    { emoji: '🤝', name: 'Agree' },
    { emoji: '🙏', name: 'Thanks' },
  ];

  const LEGACY_REACTION_MAP = {
    Like: '👍',
    Agree: '🤝',
    Thanks: '🙏',
    Heart: '❤️',
  };

  function normalizeReactionEmoji(label) {
    const value = String(label || '').trim();
    return LEGACY_REACTION_MAP[value] || value;
  }

  function ensureSwipeReplyBadge(el) {
    if (!el || el.classList.contains('system')) return null;
    let badge = el.querySelector('.swipe-reply-badge');
    if (badge) return badge;
    badge = document.createElement('span');
    badge.className = 'swipe-reply-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';
    el.appendChild(badge);
    return badge;
  }

  /**
   * Bind 1:1 swipe-right gesture on touch/pen message bubbles to trigger Reply.
   */
  function setupMessageSwipeToReply() {
    const container = $('#messages-container');
    if (!container || container.dataset.swipeBound === 'true') return;
    container.dataset.swipeBound = 'true';

    const SWIPE_SLOP = 8;
    const REPLY_THRESHOLD = 52;
    const LINEAR_CAP = 48;
    const MAX_DRAG = 84;
    let activeSwipe = null;
    let suppressClickUntil = 0;

    const resetSwipeVisuals = (swipe) => {
      const { bubble, badge } = swipe;
      bubble.classList.remove('is-swiping');
      // Flush layout before clearing inline transform so release animates via CSS transition.
      void bubble.offsetWidth;
      bubble.style.transform = '';
      if (badge) {
        badge.style.opacity = '';
        badge.style.transform = '';
        badge.classList.remove('is-ready');
      }
    };

    container.addEventListener('click', (event) => {
      if (Date.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);

    container.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
      if (event.button && event.button !== 0) return;

      const bubble = event.target.closest('.message:not(.system)');
      const msgId = bubble?.dataset.messageId;
      if (!bubble || !msgId) return;
      if (event.target.closest('a, input, textarea, select, video, audio')) return;

      activeSwipe = {
        pointerId: event.pointerId,
        bubble,
        msgId,
        badge: ensureSwipeReplyBadge(bubble),
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastTime: performance.now(),
        vx: 0,
        tx: 0,
        locked: null,
        crossed: false,
      };
    });

    container.addEventListener('pointermove', (event) => {
      if (!activeSwipe || event.pointerId !== activeSwipe.pointerId) return;
      const dx = event.clientX - activeSwipe.startX;
      const dy = event.clientY - activeSwipe.startY;

      if (!activeSwipe.locked) {
        if (Math.abs(dy) > SWIPE_SLOP && Math.abs(dy) > Math.abs(dx)) {
          activeSwipe.locked = 'y';
          return;
        }
        if (dx > SWIPE_SLOP && dx > Math.abs(dy) * 1.15) {
          activeSwipe.locked = 'x';
          activeSwipe.bubble.classList.add('is-swiping');
          try { window.getSelection()?.removeAllRanges?.(); } catch {}
          try { activeSwipe.bubble.setPointerCapture?.(event.pointerId); } catch {}
        } else {
          return;
        }
      }

      if (activeSwipe.locked !== 'x') return;

      const now = performance.now();
      const dt = Math.max(1, now - activeSwipe.lastTime);
      activeSwipe.vx = (event.clientX - activeSwipe.lastX) / dt;
      activeSwipe.lastX = event.clientX;
      activeSwipe.lastTime = now;

      const raw = Math.max(0, dx);
      const tx = raw <= LINEAR_CAP
        ? raw
        : Math.min(MAX_DRAG, LINEAR_CAP + (raw - LINEAR_CAP) * 0.28);
      activeSwipe.tx = tx;
      activeSwipe.bubble.style.transform = `translate3d(${tx.toFixed(1)}px, 0, 0)`;

      const ready = tx >= REPLY_THRESHOLD;
      if (ready && !activeSwipe.crossed) {
        activeSwipe.crossed = true;
        try { navigator.vibrate?.(10); } catch {}
      } else if (!ready) {
        activeSwipe.crossed = false;
      }

      if (activeSwipe.badge) {
        const progress = Math.min(1, tx / REPLY_THRESHOLD);
        const scale = 0.75 + 0.25 * progress;
        activeSwipe.badge.style.opacity = progress.toFixed(2);
        activeSwipe.badge.style.transform = `translate3d(0, -50%, 0) scale(${scale.toFixed(3)})`;
        activeSwipe.badge.classList.toggle('is-ready', ready);
      }
    });

    // Prevent Android Chrome compositor/overscroll from cancelling locked horizontal swipes.
    container.addEventListener('touchmove', (event) => {
      if (activeSwipe?.locked === 'x' && event.cancelable) {
        event.preventDefault();
      }
    }, { passive: false });

    const finishSwipe = (event, cancelled) => {
      if (!activeSwipe || event.pointerId !== activeSwipe.pointerId) return;
      const swipe = activeSwipe;
      activeSwipe = null;

      try {
        if (swipe.bubble.hasPointerCapture?.(event.pointerId)) {
          swipe.bubble.releasePointerCapture(event.pointerId);
        }
      } catch {}

      if (swipe.locked !== 'x') return;
      suppressClickUntil = Date.now() + 120;
      resetSwipeVisuals(swipe);

      if (!cancelled && (swipe.tx >= REPLY_THRESHOLD || (swipe.tx >= 26 && swipe.vx >= 0.45))) {
        beginReply(swipe.msgId);
      }
    };

    container.addEventListener('pointerup', (event) => finishSwipe(event, false));
    container.addEventListener('pointercancel', (event) => finishSwipe(event, true));
  }

  const REPLY_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';
  const COPY_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const CHECK_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  function appendMessageActions(el, msgId, text, options = {}) {
    ensureSwipeReplyBadge(el);

    if (options.copyable !== false && typeof text === 'string' && text.length > 0) {
      el.classList.add('has-copy');
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'message-copy-btn';
      copyButton.dataset.messageAction = 'copy';
      copyButton.title = 'Copy message';
      copyButton.setAttribute('aria-label', 'Copy message text');
      copyButton.innerHTML = COPY_ICON_SVG;
      el.appendChild(copyButton);
    }

    const actions = document.createElement('div');
    actions.className = 'message-actions';

    const replyButton = document.createElement('button');
    replyButton.type = 'button';
    replyButton.className = 'message-action is-icon';
    replyButton.dataset.messageAction = 'reply';
    replyButton.title = 'Reply';
    replyButton.setAttribute('aria-label', 'Reply to this message');
    replyButton.innerHTML = REPLY_ICON_SVG;
    actions.appendChild(replyButton);

    for (const option of REACTION_OPTIONS) {
      const reactionButton = document.createElement('button');
      reactionButton.type = 'button';
      reactionButton.className = 'message-action is-emoji';
      reactionButton.dataset.messageAction = 'reaction';
      reactionButton.dataset.reaction = option.emoji;
      reactionButton.title = option.name;
      reactionButton.setAttribute('aria-label', `React with ${option.name}`);
      reactionButton.setAttribute('aria-pressed', 'false');
      reactionButton.textContent = option.emoji;
      actions.appendChild(reactionButton);
    }

    el.appendChild(actions);
  }

  async function copyMessageText(msgId, button) {
    const message = messageRegistry.get(msgId);
    const text = message?.text;
    if (!text) {
      showToast('Nothing to copy.', 'warning');
      return;
    }
    const copied = await writeClipboardText(text);
    if (!copied) {
      showToast('Clipboard access was unavailable.', 'error');
      return;
    }
    if (button) {
      button.classList.add('is-copied');
      button.innerHTML = CHECK_ICON_SVG;
      button.setAttribute('aria-label', 'Message copied');
      clearTimeout(button._copyResetTimer);
      button._copyResetTimer = setTimeout(() => {
        button.classList.remove('is-copied');
        button.innerHTML = COPY_ICON_SVG;
        button.setAttribute('aria-label', 'Copy message text');
      }, 1500);
    }
    showToast('Message copied.', 'success');
  }

  function beginReply(msgId) {
    const message = messageRegistry.get(msgId);
    if (!message) return;
    replyTarget = {
      id: msgId,
      preview: String(message.text || '').replace(/\s+/g, ' ').trim().slice(0, 140),
    };
    $('#reply-preview-text').textContent = replyTarget.preview || 'Encrypted media';
    $('#reply-preview').classList.remove('hidden');
    $('#message-input').focus();
  }

  function clearReplyTarget() {
    replyTarget = null;
    const preview = $('#reply-preview');
    if (preview) preview.classList.add('hidden');
    const previewText = $('#reply-preview-text');
    if (previewText) previewText.textContent = '';
  }

  async function sendReaction(targetId, label) {
    const key = isGroupChat ? groupKey : sharedKey;
    const message = messageRegistry.get(targetId);
    const requestedEmoji = normalizeReactionEmoji(label);
    if (!key || !currentRoomId || !message || !requestedEmoji) return;

    const myKey = peerId || 'self';
    const current = message.reactions?.get(myKey);
    const nextEmoji = current?.emoji === requestedEmoji ? null : requestedEmoji;

    try {
      const payload = JSON.stringify({ kind: 'reaction', targetId, label: nextEmoji });
      const { cipher, nonce } = await BitMaskCrypto.encrypt(key, payload);
      await BitMaskSocket.sendMessage(currentRoomId, cipher, nonce, nextEmoji ? messageTTL : 5000);
      applyReaction(targetId, nextEmoji, nextEmoji ? messageTTL : 0, myKey);
      BitMaskSound.playOutgoing();
    } catch (err) {
      showToast('Failed to send reaction: ' + err.message, 'error');
    }
  }

  function applyReaction(targetId, label, ttl, senderPeerId = 'remote') {
    const message = messageRegistry.get(targetId);
    if (!message?.element) return;
    if (!message.reactions) message.reactions = new Map();

    const senderKey = senderPeerId || 'remote';
    const previous = message.reactions.get(senderKey);
    if (previous?.timeoutId) clearTimeout(previous.timeoutId);

    const emoji = label ? normalizeReactionEmoji(label) : '';
    if (!emoji) {
      message.reactions.delete(senderKey);
      renderMessageReactions(targetId);
      return;
    }

    const entry = { emoji, timeoutId: null };
    const reactionTtl = Number(ttl) || messageTTL;
    if (reactionTtl > 0) {
      entry.timeoutId = setTimeout(() => {
        const latest = messageRegistry.get(targetId);
        if (latest?.reactions?.get(senderKey) === entry) {
          latest.reactions.delete(senderKey);
          renderMessageReactions(targetId);
        }
      }, reactionTtl);
    }

    message.reactions.set(senderKey, entry);
    renderMessageReactions(targetId);
  }

  function renderMessageReactions(targetId) {
    const message = messageRegistry.get(targetId);
    if (!message?.element) return;

    const myKey = peerId || 'self';
    const myEmoji = message.reactions?.get(myKey)?.emoji || '';
    const counts = new Map();

    if (message.reactions) {
      for (const [senderKey, entry] of message.reactions.entries()) {
        const current = counts.get(entry.emoji) || { count: 0, reactedByMe: false };
        current.count += 1;
        if (senderKey === myKey) current.reactedByMe = true;
        counts.set(entry.emoji, current);
      }
    }

    // Highlight active single reaction button in the action bar
    message.element.querySelectorAll('.message-actions [data-message-action="reaction"]').forEach((btn) => {
      const isActive = btn.dataset.reaction === myEmoji;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });

    let reactionsEl = message.element.querySelector('.message-reactions');
    if (counts.size === 0) {
      reactionsEl?.remove();
      return;
    }

    if (!reactionsEl) {
      reactionsEl = document.createElement('div');
      reactionsEl.className = 'message-reactions';
      message.element.insertBefore(reactionsEl, message.element.querySelector('.message-meta'));
    }

    const chips = [];
    for (const [emoji, info] of counts.entries()) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `message-reaction-chip${info.reactedByMe ? ' active' : ''}`;
      chip.dataset.messageAction = 'reaction';
      chip.dataset.reaction = emoji;
      chip.setAttribute('aria-pressed', String(info.reactedByMe));
      chip.setAttribute('aria-label', `${emoji} (${info.count})`);

      const emojiSpan = document.createElement('span');
      emojiSpan.className = 'reaction-emoji';
      emojiSpan.textContent = emoji;

      const countSpan = document.createElement('span');
      countSpan.className = 'reaction-count';
      countSpan.textContent = String(info.count);

      chip.append(emojiSpan, countSpan);
      chips.push(chip);
    }

    reactionsEl.replaceChildren(...chips);
  }

  function decodeMessagePayload(plaintext) {
    try {
      const parsed = JSON.parse(plaintext);
      if (parsed?.kind === 'reaction') return parsed;
      if (parsed?.kind === 'profile') return parsed;
      if (parsed?.kind === 'text' && typeof parsed.text === 'string') return parsed;
    } catch {
      // Messages from older clients are raw plaintext and remain readable.
    }
    return { kind: 'text', text: plaintext, replyTo: null };
  }

  function createMessageMeta(ttl, type = '') {
    const meta = document.createElement('div');
    meta.className = 'message-meta';

    const lockIcon = document.createElement('span');
    lockIcon.className = 'lock-icon';
    lockIcon.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';

    const time = document.createElement('span');
    time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const timer = document.createElement('span');
    timer.className = 'self-destruct-timer';
    timer.dataset.ttl = ttl;
    timer.textContent = Number(ttl) > 0 ? '' : 'No expiry';

    meta.appendChild(lockIcon);
    meta.appendChild(time);
    if (type.includes('outgoing')) {
      const receipt = document.createElement('span');
      receipt.className = 'message-receipt';
      receipt.setAttribute('aria-label', 'Sent securely');
      receipt.title = 'Sent securely';
      receipt.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/><path d="m9 12 4 4L23 6"/></svg>';
      meta.appendChild(receipt);
    }
    meta.appendChild(timer);

    // Create the shrinking visual progress bar
    const progressContainer = document.createElement('div');
    progressContainer.className = 'destruct-progress-container';
    const progressBar = document.createElement('div');
    progressBar.className = 'destruct-progress-bar';
    progressContainer.appendChild(progressBar);
    if (Number(ttl) <= 0) progressContainer.classList.add('hidden');
    meta.appendChild(progressContainer);

    return { el: meta, timerEl: timer, progressBarEl: progressBar };
  }

  // ══════════════════════════════════════════════════════════
  //  SELF-DESTRUCT TIMERS
  // ══════════════════════════════════════════════════════════

  function startSelfDestruct(msgId, el, timerEl, progressBarEl, ttl) {
    if (!Number(ttl) || Number(ttl) <= 0) return;
    const endTime = Date.now() + ttl;

    // Trigger GPU-accelerated transition on progress bar (zero main-thread layout thrashing)
    if (progressBarEl) {
      progressBarEl.style.transformOrigin = 'left center';
      progressBarEl.style.transition = `transform ${ttl}ms linear`;
      requestAnimationFrame(() => {
        progressBarEl.style.transform = 'scaleX(0)';
      });
    }

    function check() {
      const remaining = endTime - Date.now();
      if (remaining <= 0) {
        BitMaskSound.playDestroy();
        destroyMessage(el);
        if (messageTimers.has(msgId)) {
          clearInterval(messageTimers.get(msgId));
          messageTimers.delete(msgId);
        }
        return;
      }

      timerEl.textContent = formatCountdown(remaining);

      if (remaining < 5000) {
        el.classList.add('expiring');
      } else if (remaining < 15000) {
        el.classList.add('warning');
      }
    }

    check();
    const timerId = setInterval(check, 250);
    messageTimers.set(msgId, timerId);
  }

  function destroyMessage(el) {
    const msgId = el.dataset.messageId;
    if (msgId) {
      const record = messageRegistry.get(msgId);
      record?.reactions?.forEach((entry) => {
        if (entry?.timeoutId) clearTimeout(entry.timeoutId);
      });
      forgetMediaUrl(msgId);
      messageRegistry.delete(msgId);
    }
    el.classList.add('destroying');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => { if (el.parentNode) el.remove(); }, 1000);
  }

  function destroyAllMessages() {
    messageTimers.forEach(timer => clearInterval(timer));
    messageTimers.clear();
    $$('.message').forEach(el => destroyMessage(el));
    messageRegistry.clear();
    clearIncomingFileTransfers();
    clearReplyTarget();
    revokeAllMediaUrls();
  }

  function addSystemMessage(text) {
    const container = $('#messages-container');
    const el = document.createElement('div');
    el.className = 'message system';
    el.textContent = text;
    container.appendChild(el);
    container.scrollTop = container.scrollHeight;
    return el;
  }

  // ══════════════════════════════════════════════════════════
  //  MODAL HELPERS
  // ══════════════════════════════════════════════════════════

  function openModal(id) {
    const modal = $(`#${id}`);
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
  }

  function hideInviteQrModals() {
    stopInviteExpiryTimer();
    const peerQr = $('#qr-container');
    if (peerQr) peerQr.innerHTML = '';
    const roomQr = $('#room-invite-qr-container');
    if (roomQr) roomQr.innerHTML = '';
    qrInviteToken = null;
    qrInvitePayload = null;
    qrInviteExpiresAt = null;
    roomInviteToken = null;
    roomInvitePayload = null;
    roomInviteExpiresAt = null;
    closeModal('qr-modal');
    closeModal('room-created-modal');
    stopQrScanner();
    closeModal('qr-scanner-modal');
  }

  function closeModal(id) {
    if (id === 'media-preview-modal') {
      closeMediaPreview();
      return;
    }
    if (id === 'qr-modal' || id === 'room-created-modal') {
      stopInviteExpiryTimer();
    }
    if (id === 'view-once-modal' && activeViewOnceCleanup) {
      activeViewOnceCleanup();
    }
    const modal = $(`#${id}`);
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
  }

  // ══════════════════════════════════════════════════════════
  //  SYNC TOGGLES
  // ══════════════════════════════════════════════════════════

  function syncSoundToggle() {
    const on = BitMaskSound.isEnabled();
    $('#sound-icon-on')?.classList.toggle('hidden', !on);
    $('#sound-icon-off')?.classList.toggle('hidden', on);
  }

  function syncRememberMeToggle() {
    const toggle = $('#remember-me-toggle');
    if (toggle) toggle.checked = BitMaskIdentity.isPersistent();
    syncIdentityModeChip();
  }

  // ══════════════════════════════════════════════════════════
  //  STATUS & TOASTS
  // ══════════════════════════════════════════════════════════

  function updateStatus(status) {
    const dot = $('#status-dot');
    const label = $('#status-label');
    if (!dot || !label) return;
    dot.className = `status-dot ${status}`;
    if (status === 'online') {
      label.textContent = 'Online · RAM-only relay';
    } else if (status === 'reconnecting') {
      label.textContent = 'Reconnecting…';
    } else {
      label.textContent = status.charAt(0).toUpperCase() + status.slice(1);
    }
  }

  async function updateChatSafetyStrip() {
    const strip = $('#chat-safety-strip');
    const emojisEl = $('#chat-safety-emojis');
    if (!strip || !emojisEl) return;

    const key = isGroupChat ? groupKey : sharedKey;
    if (!key || !BitMaskCrypto?.deriveSafetyEmojis) {
      emojisEl.textContent = '';
      strip.classList.add('hidden');
      return;
    }

    try {
      const result = await BitMaskCrypto.deriveSafetyEmojis(key);
      if (!result?.sequence) {
        emojisEl.textContent = '';
        strip.classList.add('hidden');
        return;
      }
      emojisEl.textContent = result.sequence;
      strip.setAttribute(
        'aria-label',
        `Session key safety emojis: ${result.sequence}. Compare aloud on a call to confirm zero interception.`
      );
      strip.classList.remove('hidden');
    } catch (err) {
      console.warn('[BitMask] Failed to derive safety emojis:', err);
      emojisEl.textContent = '';
      strip.classList.add('hidden');
    }
  }

  function updateChatSessionStatus(status) {
    const statusEl = $('#chat-session-status');
    const label = $('#chat-session-status-label');
    if (!statusEl || !label) return;
    const online = status === 'online';
    statusEl.classList.toggle('offline', status === 'offline');
    statusEl.classList.toggle('reconnecting', status === 'reconnecting');
    label.textContent = online ? 'Secure session' : status === 'offline' ? 'Offline' : 'Reconnecting…';
    if (online) updateRetryButtons(false);
  }

  function startQualityMonitor() {
    stopQualityMonitor();
    measureConnectionQuality();
    qualityInterval = setInterval(measureConnectionQuality, 10000);
  }

  function stopQualityMonitor() {
    if (qualityInterval) clearInterval(qualityInterval);
    qualityInterval = null;
    updateNetworkQuality(null);
  }

  async function measureConnectionQuality() {
    try {
      const latency = await BitMaskSocket.measureLatency();
      updateNetworkQuality(latency);
    } catch {
      updateNetworkQuality(null);
    }
  }

  function updateNetworkQuality(latency) {
    const quality = $('#network-quality');
    const label = $('#network-quality-label');
    if (!quality || !label) return;

    quality.classList.remove('excellent', 'good', 'fair', 'poor', 'unknown');
    if (!Number.isFinite(latency)) {
      quality.classList.add('unknown');
      label.textContent = 'Unavailable';
      quality.title = 'Connection quality unavailable';
      return;
    }

    const state = latency < 100 ? 'excellent' : latency < 220 ? 'good' : latency < 450 ? 'fair' : 'poor';
    quality.classList.add(state);
    label.textContent = `${latency} ms`;
    quality.title = `Connection latency: ${latency} ms`;
  }

  async function prepareFileForSending(file, onProgress) {
    const type = file.type || guessMimeType(file.name);
    const shouldOptimize = type.startsWith('image/') && !['image/gif', 'image/svg+xml'].includes(type);
    if (!shouldOptimize || typeof window.createImageBitmap !== 'function') return file;

    onProgress?.('Optimizing image locally…');
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
      const maxDimension = 1920;
      const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { alpha: true });
      context.drawImage(bitmap, 0, 0, width, height);
      const compressed = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
      bitmap.close?.();
      if (!compressed || compressed.size >= file.size) return file;

      const baseName = (file.name || 'image').replace(/\.[^/.]+$/, '');
      return new File([compressed], `${baseName}.jpg`, {
        type: 'image/jpeg',
        lastModified: Date.now(),
      });
    } catch (err) {
      bitmap?.close?.();
      console.info('[BitMask] Image optimization skipped:', err.message);
      return file;
    }
  }

  async function openQrScanner() {
    if (await openNativeQrScanner()) return;

    const status = $('#qr-scanner-status');
    const placeholder = $('#qr-scanner-placeholder');
    openModal('qr-scanner-modal');
    stopQrScanner();
    if (status) status.textContent = 'Preparing camera scanner…';
    if (placeholder) placeholder.classList.remove('hidden');

    if (typeof window.BarcodeDetector !== 'function') {
      if (status) status.textContent = 'Camera scanning is unavailable in this browser.';
      return;
    }

    try {
      const formats = await BarcodeDetector.getSupportedFormats();
      if (!formats.includes('qr_code')) throw new Error('QR scanning is not supported by this browser.');
      qrDetector = new BarcodeDetector({ formats: ['qr_code'] });
      await startQrCamera();
    } catch (err) {
      if (status) status.textContent = err.name === 'NotAllowedError'
        ? 'Camera permission was not granted. Close this view and try again.'
        : 'Camera scanner is unavailable in this browser.';
      console.info('[BitMask] QR camera unavailable:', err.message);
    }
  }

  async function openNativeQrScanner() {
    if (!window.BitMaskConfig?.isNative || !window.Capacitor?.registerPlugin) return false;

    try {
      const scanner = window.Capacitor.registerPlugin('CapacitorBarcodeScanner');
      const result = await scanner.scanBarcode({
        hint: 0,
        scanInstructions: 'Scan a BitMask peer or room QR code',
        scanButton: false,
        cameraDirection: 1,
        scanOrientation: 3,
        cancelButtonAccessibilityLabel: 'Cancel QR scan',
        android: { scanningLibrary: 'MLKIT' },
      });
      const rawValue = result?.ScanResult;
      if (rawValue) handleScannedValue(rawValue);
      return true;
    } catch (error) {
      const message = String(error?.message || error || '').toLowerCase();
      if (message.includes('cancel')) return true;
      console.info('[BitMask] Native QR scanner unavailable:', error);
      return false;
    }
  }

  async function startQrCamera() {
    if (!qrDetector) return;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera API unavailable.');
    qrScannerStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    const video = $('#qr-scanner-video');
    video.srcObject = qrScannerStream;
    await video.play();
    video.classList.add('active');
    $('#qr-scanner-placeholder')?.classList.add('hidden');
    $('#qr-scanner-status').textContent = 'Point your camera at a BitMask QR code.';
    scanQrFrame();
  }

  function scanQrFrame() {
    if (!qrScannerStream || !qrDetector || !$('#qr-scanner-video') || $('#qr-scanner-modal').classList.contains('hidden')) return;
    qrScannerFrame = requestAnimationFrame(async () => {
      if (!qrScanBusy) {
        qrScanBusy = true;
        try {
          const results = await qrDetector.detect($('#qr-scanner-video'));
          if (results?.[0]?.rawValue) {
            handleScannedValue(results[0].rawValue);
            return;
          }
        } catch (err) {
          console.info('[BitMask] QR frame skipped:', err.message);
        } finally {
          qrScanBusy = false;
        }
      }
      scanQrFrame();
    });
  }

  async function handleScannedValue(rawValue) {
    const result = parseScannedValue(rawValue);
    if (!result) {
      $('#qr-scanner-status').textContent = 'That QR code is not a BitMask peer or room code.';
      return;
    }

    stopQrScanner();
    closeModal('qr-scanner-modal');
    if (result.kind === 'invite') {
      try {
        const invite = await BitMaskSocket.redeemInvite(result.token);
        pendingInviteToken = invite.token;
        history.replaceState(null, document.title, `${window.location.pathname}${window.location.search}`);
        if (invite.kind === 'peer') {
          $('#target-peer-input').value = invite.value;
          showToast('One-time peer invite accepted. Connecting…', 'success');
          submitForm($('#connect-form'));
        } else {
          $('#room-code-input').value = invite.value;
          showToast('One-time room invite accepted. Joining…', 'success');
          submitForm($('#join-group-form'));
        }
      } catch (err) {
        pendingInviteToken = null;
        showToast(`Invite unavailable: ${err.message}`, 'error');
      }
    } else if (result.kind === 'peer') {
      $('#target-peer-input').value = result.value;
      showToast('Peer ID scanned. Connecting…', 'success');
      submitForm($('#connect-form'));
    } else {
      $('#room-code-input').value = result.value;
      showToast('Room code scanned. Joining…', 'success');
      submitForm($('#join-group-form'));
    }
  }

  function submitForm(form) {
    if (!form) return;
    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
  }

  function parseScannedValue(rawValue) {
    const raw = String(rawValue || '').trim();
    if (!raw) return null;

    let value = raw;
    try {
      const url = new URL(raw);
      if (url.hash) value = url.hash;
    } catch {
      // The QR may contain a raw peer ID or room code rather than a URL.
    }

    const hash = value.replace(/^#/, '');
    const inviteMatch = hash.match(/^invite=(BM1\/[PR]\/[A-F0-9]{24})$/i);
    if (inviteMatch) {
      return parseScannedValue(inviteMatch[1]);
    }
    const payloadMatch = hash.match(/^BM1\/([PR])\/([A-F0-9]{24})$/i);
    if (payloadMatch) {
      return { kind: 'invite', token: payloadMatch[2].toUpperCase() };
    }
    const peerMatch = hash.match(/^peer=([A-Fa-f0-9\s-]{16,24})$/i);
    if (peerMatch) value = peerMatch[1];
    const roomMatch = hash.match(/^room=([A-Za-z0-9]{6})$/i);
    if (roomMatch) return { kind: 'room', value: roomMatch[1].toUpperCase() };

    const compact = value.replace(/[\s\-·]/g, '').toUpperCase();
    if (/^[A-F0-9]{16}$/.test(compact)) return { kind: 'peer', value: compact };
    if (/^[A-HJ-NP-Z2-9]{6}$/.test(compact)) return { kind: 'room', value: compact };
    return null;
  }

  function stopQrCameraOnly() {
    if (qrScannerFrame) cancelAnimationFrame(qrScannerFrame);
    qrScannerFrame = null;
    if (qrScannerStream) {
      qrScannerStream.getTracks().forEach(track => track.stop());
      qrScannerStream = null;
    }
    const video = $('#qr-scanner-video');
    if (video) {
      video.pause();
      video.srcObject = null;
      video.classList.remove('active');
    }
  }

  function stopQrScanner() {
    stopQrCameraOnly();
    qrScanBusy = false;
  }

  function closeQrScannerModal() {
    stopQrScanner();
    closeModal('qr-scanner-modal');
  }

  function showToast(message, type = 'info') {
    const container = $('#toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    toast.offsetHeight; // reflow
    toast.classList.add('show');

    setTimeout(() => {
      toast.classList.remove('show');
      toast.addEventListener('transitionend', () => toast.remove(), { once: true });
      setTimeout(() => { if (toast.parentNode) toast.remove(); }, 500);
    }, 3500);
  }

  // ══════════════════════════════════════════════════════════
  //  HELPERS
  // ══════════════════════════════════════════════════════════

  function formatPeerId(id) {
    if (!id) return '----';
    return String(id).match(/.{1,4}/g).join(' · ');
  }

  function formatTTL(ms) {
    if (!Number(ms)) return 'Off';
    if (ms < 60000) return `${ms / 1000}s`;
    if (ms < 3600000) return `${ms / 60000}m`;
    return `${ms / 3600000}h`;
  }

  function formatCountdown(ms) {
    if (ms < 60000) return `${Math.ceil(ms / 1000)}s`;
    if (ms < 3600000) {
      const m = Math.floor(ms / 60000);
      const s = Math.ceil((ms % 60000) / 1000);
      return `${m}m ${s}s`;
    }
    const h = Math.floor(ms / 3600000);
    const m = Math.ceil((ms % 3600000) / 60000);
    return `${h}h ${m}m`;
  }

  function formatFileSize(bytes) {
    bytes = Number(bytes) || 0;
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function getFileIcon(mimeType) {
    if (!mimeType) return 'FILE';
    if (mimeType.startsWith('image/')) return 'IMG';
    if (mimeType.startsWith('video/')) return 'VID';
    if (mimeType.startsWith('audio/')) return 'AUD';
    if (mimeType.includes('pdf')) return 'PDF';
    if (mimeType.includes('zip') || mimeType.includes('rar') || mimeType.includes('7z')) return 'ZIP';
    if (mimeType.includes('text')) return 'TXT';
    return 'FILE';
  }

  function normalizeFileMetadata(metadata = {}) {
    const name = typeof metadata.name === 'string' && metadata.name.trim()
      ? metadata.name.trim().slice(-120)
      : 'Encrypted file';
    const rawMime = typeof metadata.mimeType === 'string' ? metadata.mimeType.trim() : '';
    const mimeType = /^[\w.+-]+\/[\w.+-]+(?:;[^\s]+)?$/.test(rawMime)
      ? rawMime.slice(0, 120)
      : 'application/octet-stream';
    return {
      name,
      mimeType,
      size: Math.max(0, Number(metadata.size) || 0),
      originalSize: Math.max(0, Number(metadata.originalSize) || Number(metadata.size) || 0),
      optimized: metadata.optimized === true,
      viewOnce: metadata.viewOnce === true,
    };
  }

  function guessMimeType(name = '') {
    const extension = String(name).toLowerCase().split('.').pop();
    const types = {
      avif: 'image/avif',
      bmp: 'image/bmp',
      gif: 'image/gif',
      heic: 'image/heic',
      jpeg: 'image/jpeg',
      jpg: 'image/jpeg',
      png: 'image/png',
      svg: 'image/svg+xml',
      webp: 'image/webp',
      mp3: 'audio/mpeg',
      ogg: 'audio/ogg',
      wav: 'audio/wav',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      pdf: 'application/pdf',
      json: 'application/json',
      txt: 'text/plain',
      zip: 'application/zip',
    };
    return types[extension] || 'application/octet-stream';
  }

  function cancelTyping() {
    if (isTypingSent && currentRoomId) {
      BitMaskSocket.sendTyping(currentRoomId, false);
      isTypingSent = false;
    }
  }

  function autoResizeInput() {
    const input = $('#message-input');
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  }

  function setupTtlSelector() {
    const selector = $('#ttl-selector');
    const toggle = $('#ttl-toggle-btn');
    const menu = $('#ttl-menu');
    if (!selector || !toggle || !menu || selector.dataset.ready === 'true') return;
    selector.dataset.ready = 'true';

    const options = () => [...menu.querySelectorAll('.ttl-option')];
    const closeMenu = (restoreFocus = false) => {
      menu.classList.add('hidden');
      toggle.setAttribute('aria-expanded', 'false');
      if (restoreFocus) toggle.focus();
    };
    const openMenu = (focusActive = false) => {
      menu.classList.remove('hidden');
      toggle.setAttribute('aria-expanded', 'true');
      if (focusActive) {
        const active = options().find(option => option.classList.contains('active')) || options()[0];
        active?.focus();
      }
    };
    const focusOption = (offset) => {
      const items = options();
      const current = items.indexOf(document.activeElement);
      const next = current < 0 ? 0 : (current + offset + items.length) % items.length;
      items[next]?.focus();
    };

    toggle.addEventListener('click', () => {
      if (menu.classList.contains('hidden')) openMenu(false);
      else closeMenu();
    });

    toggle.addEventListener('keydown', (event) => {
      if (['Enter', ' ', 'ArrowDown'].includes(event.key)) {
        event.preventDefault();
        openMenu(true);
      } else if (event.key === 'Escape') {
        closeMenu();
      }
    });

    options().forEach(option => {
      option.addEventListener('click', () => {
        messageTTL = Number(option.dataset.ttl) || 0;
        syncTtlSelector();
        syncSessionBannerTTL();
        closeMenu();
        showToast(messageTTL > 0 ? `Messages self-destruct in ${option.textContent}` : 'Self-destruct disabled for new messages', messageTTL > 0 ? 'info' : 'warning');
      });
    });

    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusOption(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusOption(-1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        options()[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        options().at(-1)?.focus();
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        document.activeElement?.click();
      }
    });

    document.addEventListener('click', (event) => {
      if (!selector.contains(event.target)) closeMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !menu.classList.contains('hidden')) closeMenu(true);
    });
    syncTtlSelector();
  }

  function syncTtlSelector() {
    const label = $('#ttl-label');
    const menu = $('#ttl-menu');
    if (!label || !menu) return;
    label.textContent = formatTTL(messageTTL);
    menu.querySelectorAll('.ttl-option').forEach(option => {
      const active = Number(option.dataset.ttl) === Number(messageTTL);
      option.classList.toggle('active', active);
      option.setAttribute('aria-checked', String(active));
    });
  }

  function syncSessionBannerTTL() {
    $$('.ttl-tag').forEach(tag => {
      tag.textContent = formatTTL(messageTTL);
    });
  }

  // ══════════════════════════════════════════════════════════
  //  GROUP HELPERS
  // ══════════════════════════════════════════════════════════

  function peerColor(pid) {
    // Deterministic color index 0-9 based on peer ID
    let hash = 0;
    for (let i = 0; i < pid.length; i++) {
      hash = ((hash << 5) - hash + pid.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 10;
  }

  function updateMemberCount(count) {
    const safeCount = Number(count) || 0;
    $('#member-count').textContent = safeCount;
    const detailsCount = $('#room-details-member-count');
    if (detailsCount) detailsCount.textContent = safeCount;
  }

  function updateRoomControlsUI() {
    const code = $('#room-details-code');
    const host = $('#room-details-host');
    const closeButton = $('#room-close-btn');
    const status = $('#room-controls-status');
    if (!code || !host || !closeButton || !status) return;

    code.textContent = roomCode || '------';
    host.textContent = roomHostPeerId
      ? `Host: ${roomHostPeerId === peerId ? 'you' : formatPeerId(roomHostPeerId)}`
      : 'Host: ----';
    closeButton.classList.toggle('hidden', !isHost || !isGroupChat);
    status.textContent = isHost
      ? 'You are the host. You can remove members or close this room for everyone.'
      : 'You can copy the room link or leave this room at any time.';
  }

  function leaveCurrentRoom() {
    if (!currentRoomId) return;
    BitMaskSocket.leaveRoom(currentRoomId);
    closeModal('members-modal');
    closeModal('room-controls-modal');
    destroyAllMessages();
    switchToLanding();
    resetChatState();
    showToast('You left the room.', 'info');
  }

  function updateTypingIndicator() {
    const indicator = $('#typing-indicator');
    if (typingPeers.size === 0) {
      indicator.classList.remove('visible');
      return;
    }
    indicator.classList.add('visible');
    const span = indicator.querySelector('span:last-child');
    if (typingPeers.size === 1) {
      const pid = [...typingPeers][0];
      span.textContent = `${getPeerDisplayName(pid, true)} is typing...`;
    } else if (typingPeers.size === 2) {
      const ids = [...typingPeers];
      span.textContent = `${getPeerDisplayName(ids[0], true)} & ${getPeerDisplayName(ids[1], true)} are typing...`;
    } else {
      span.textContent = `${typingPeers.size} peers are typing...`;
    }
  }

  function renderMembersList() {
    const list = $('#members-list');
    if (!list) return;
    list.innerHTML = '';

    for (const [pid] of groupMembers) {
      const item = document.createElement('div');
      item.className = 'member-item';

      const avatar = document.createElement('div');
      avatar.className = 'member-avatar';
      const colorIdx = peerColor(pid);
      const colors = ['#195848', '#2C4A52', '#7C512D', '#8A4E08', '#4F5D4A', '#6B4E3D', '#2E5B4E', '#7A4F3A', '#3B5E54', '#78511C'];
      avatar.style.background = colors[colorIdx];
      avatar.textContent = pid.slice(0, 2);

      const details = document.createElement('div');
      details.className = 'member-details';

      const peerIdEl = document.createElement('div');
      peerIdEl.className = 'member-peer-id';
      const displayNick = pid === peerId ? nickname : peerNicknames.get(pid);
      peerIdEl.textContent = displayNick ? `${displayNick} (${pid.slice(0, 8)}…)` : formatPeerId(pid);

      const role = document.createElement('div');
      role.className = 'member-role';
      const roles = [];
      if (pid === peerId) roles.push('<span class="member-badge-you">you</span>');
      if (pid === roomHostPeerId) roles.push('<span class="member-badge-host">host</span>');
      role.innerHTML = roles.join(' · ') || 'member';

      details.appendChild(peerIdEl);
      details.appendChild(role);

      item.appendChild(avatar);
      item.appendChild(details);
      if (isHost && pid !== peerId) {
        const removeButton = document.createElement('button');
        removeButton.type = 'button';
        removeButton.className = 'member-remove-btn';
        removeButton.textContent = 'Remove';
        removeButton.setAttribute('aria-label', `Remove peer ${formatPeerId(pid)} from the room`);
        removeButton.addEventListener('click', async () => {
          if (!confirm(`Remove ${formatPeerId(pid)} from this room?`)) return;
          removeButton.disabled = true;
          try {
            await BitMaskSocket.removeRoomMember(currentRoomId, pid);
            groupMembers.delete(pid);
            updateMemberCount(groupMembers.size);
            renderMembersList();
            updateRoomControlsUI();
            showToast('Member removed from the room.', 'success');
          } catch (err) {
            removeButton.disabled = false;
            showToast(`Could not remove member: ${err.message}`, 'error');
          }
        });
        item.appendChild(removeButton);
      }
      list.appendChild(item);
    }
  }

  // ══════════════════════════════════════════════════════════
  //  ONE-CLICK HASH INVITE LINKS (#room=CODE)
  // ══════════════════════════════════════════════════════════

  function checkUrlHash() {
    const hash = window.location.hash;
    if (hash.startsWith('#invite=')) {
      const payload = decodeURIComponent(hash.slice('#invite='.length));
      handleScannedValue(payload);
      return;
    }
    if (hash.startsWith('#room=')) {
      const code = hash.replace('#room=', '').trim();
      if (code && code.length === 6) {
        $('#room-code-input').value = code.toUpperCase();
        showToast(`Auto-joining room ${code.toUpperCase()} from invite link...`, 'info');
        setTimeout(() => {
          submitForm($('#join-group-form'));
        }, 600);
      }
    } else if (hash.startsWith('#peer=')) {
      const pid = hash.replace('#peer=', '').trim();
      if (pid && pid.length === 16) {
        $('#target-peer-input').value = pid.toUpperCase();
        showToast(`Connecting to peer ${pid.toUpperCase()}...`, 'info');
        setTimeout(() => {
          submitForm($('#connect-form'));
        }, 600);
      }
    }
  }

  // ── Public API ─────────────────────────────────────────────
  return { init, initInstallSupport: setupInstallPrompt };
})();

// Boot up when DOM is ready
// The script is loaded at the end of the document, so install events can be
// captured immediately instead of waiting for async identity setup.
BitMaskApp.initInstallSupport?.();
document.addEventListener('DOMContentLoaded', BitMaskApp.init);
