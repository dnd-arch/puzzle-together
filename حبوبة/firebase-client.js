// Complete Firebase Realtime Database client for PUZZLE TOGETHER (/sharedRoom).
// Uses window.FIREBASE_CONFIG from firebase-config.js.
// Supports: Anonymous Auth persistence, 2-slot room, .info/connected presence,
// ephemeral prepChat & gameChat, throttled piece sync, piece locks, shared timer,
// unlimited shared hints, and permanent completion records (without messages).
window.SharedFirebase = (function () {
  let app = null;
  let auth = null;
  let db = null;
  let currentUid = null;
  let currentSlot = null; // 'player1' | 'player2'
  let currentName = 'Player';
  let lastMoveWrite = 0;
  const MOVE_THROTTLE_MS = 80; // ~12.5 updates/sec max during active drag

  function ensureInit() {
    if (!window.firebase || !window.FIREBASE_CONFIG) return false;
    if (!app) {
      app = firebase.initializeApp(window.FIREBASE_CONFIG);
      auth = firebase.auth();
      db = firebase.database();
      // Persist Anonymous Auth across refreshes and Android WebView restarts
      auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {});
    }
    return true;
  }

  async function connect(displayName) {
    if (!ensureInit()) return null;
    const user = auth.currentUser || (await auth.signInAnonymously()).user;
    currentUid = user.uid;
    currentName = (displayName || '').trim().slice(0, 20) || 'Player';

    // Claim one of the two permanent player slots (reject a 3rd unauthorized player)
    const playersRef = db.ref('sharedRoom/players');
    const snap = await playersRef.once('value');
    const slots = snap.val() || {};

    if (slots.player1 && slots.player1.uid === currentUid) {
      currentSlot = 'player1';
    } else if (slots.player2 && slots.player2.uid === currentUid) {
      currentSlot = 'player2';
    } else if (!slots.player1) {
      currentSlot = 'player1';
      await playersRef.child('player1').set({ uid: currentUid, name: currentName, joinedAt: firebase.database.ServerValue.TIMESTAMP });
    } else if (!slots.player2) {
      currentSlot = 'player2';
      await playersRef.child('player2').set({ uid: currentUid, name: currentName, joinedAt: firebase.database.ServerValue.TIMESTAMP });
    } else {
      throw new Error('Room already has both players (Imad & Ikramo).');
    }

    // Update profile
    await db.ref('sharedRoom/profiles/' + currentUid).update({
      uid: currentUid,
      slot: currentSlot,
      name: currentName,
      lastActive: firebase.database.ServerValue.TIMESTAMP
    });

    // Reliable presence tracking via .info/connected + onDisconnect()
    const presenceRef = db.ref('sharedRoom/presence/' + currentUid);
    db.ref('.info/connected').on('value', (s) => {
      if (s.val() === true) {
        presenceRef.onDisconnect().update({
          online: false,
          lastSeen: firebase.database.ServerValue.TIMESTAMP
        });
        presenceRef.set({
          uid: currentUid,
          slot: currentSlot,
          name: currentName,
          online: true,
          lastSeen: firebase.database.ServerValue.TIMESTAMP
        });
      }
    });

    return { uid: currentUid, slot: currentSlot, name: currentName };
  }

  // ---- Preparation Room (selection, readiness, ephemeral chat) ----
  function proposeSelection(puzzleId, cols, rows) {
    if (!db || !currentUid) return;
    db.ref('sharedRoom/preparation/selection').set({
      puzzleId,
      cols,
      rows,
      byUid: currentUid,
      updatedAt: firebase.database.ServerValue.TIMESTAMP
    });
    // Reset both readiness states when selection changes
    db.ref('sharedRoom/preparation/readiness').set({
      player1: false,
      player2: false
    });
  }

  function setReady(ready) {
    if (!db || !currentSlot) return;
    db.ref('sharedRoom/preparation/readiness/' + currentSlot).set(Boolean(ready));
  }

  function sendPrepMessage(text) {
    if (!db || !currentUid || !text.trim()) return;
    db.ref('sharedRoom/preparation/chat').push({
      uid: currentUid,
      name: currentName,
      text: text.trim().slice(0, 400),
      ts: firebase.database.ServerValue.TIMESTAMP
    });
  }

  function clearPrepChat() {
    if (!db) return;
    return db.ref('sharedRoom/preparation/chat').remove();
  }

  // ---- Active Cooperative Puzzle Session ----
  function startActiveSession(metadata) {
    if (!db) return;
    clearPrepChat();
    return db.ref('sharedRoom/activeSession').set({
      metadata: {
        ...metadata,
        startedAt: firebase.database.ServerValue.TIMESTAMP
      },
      timer: {
        startedAt: firebase.database.ServerValue.TIMESTAMP,
        paused: false
      },
      pieceStates: {},
      pieceLocks: {},
      gameChat: {},
      completion: null
    });
  }

  function lockPieceGroup(groupId) {
    if (!db || !currentUid) return;
    const lockRef = db.ref('sharedRoom/activeSession/pieceLocks/' + groupId);
    lockRef.onDisconnect().remove();
    return lockRef.set({
      uid: currentUid,
      name: currentName,
      ts: firebase.database.ServerValue.TIMESTAMP
    });
  }

  function unlockPieceGroup(groupId) {
    if (!db) return;
    return db.ref('sharedRoom/activeSession/pieceLocks/' + groupId).remove();
  }

  function syncPieces(updates, force = false) {
    if (!db || !Array.isArray(updates) || updates.length === 0) return;
    const now = performance.now();
    if (!force && now - lastMoveWrite < MOVE_THROTTLE_MS) return;
    lastMoveWrite = now;

    const batch = {};
    for (const u of updates) {
      batch['sharedRoom/activeSession/pieceStates/' + u.id] = {
        x: Number(u.x.toFixed(1)),
        y: Number(u.y.toFixed(1)),
        rot: Number(u.rot.toFixed(4)),
        groupId: u.groupId,
        z: u.z || 1
      };
    }
    return db.ref().update(batch);
  }

  function sendGameMessage(text) {
    if (!db || !currentUid || !text.trim()) return;
    db.ref('sharedRoom/activeSession/gameChat').push({
      uid: currentUid,
      name: currentName,
      text: text.trim().slice(0, 400),
      ts: firebase.database.ServerValue.TIMESTAMP
    });
  }

  function clearGameChat() {
    if (!db) return;
    return db.ref('sharedRoom/activeSession/gameChat').remove();
  }

  function triggerSharedHint() {
    if (!db || !currentUid) return;
    return db.ref('sharedRoom/activeSession/hintTrigger').set({
      uid: currentUid,
      name: currentName,
      ts: firebase.database.ServerValue.TIMESTAMP
    });
  }

  function recordCompletion(record) {
    if (!db) return;
    // Never include chat messages in completion records
    const { messages, ...clean } = record || {};
    return db.ref('sharedRoom/records').push({
      ...clean,
      completedAt: firebase.database.ServerValue.TIMESTAMP
    });
  }

  return {
    connect,
    proposeSelection,
    setReady,
    sendPrepMessage,
    clearPrepChat,
    startActiveSession,
    lockPieceGroup,
    unlockPieceGroup,
    syncPieces,
    sendGameMessage,
    clearGameChat,
    triggerSharedHint,
    recordCompletion,
    getUid: () => currentUid,
    getSlot: () => currentSlot,
    getDb: () => db
  };
})();
