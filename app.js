(() => {
  const STORAGE_KEY = 'housie_helper_state_v1';

  const GEMINI_PROMPT = `Extract every Housie (Tambola) ticket visible in this image and return ONLY valid JSON—no markdown, no explanation, no extra text.

Rules for each ticket:
- Each ticket is a 3x9 grid (3 rows, 9 columns).
- Use null for empty/blank cells and integers for numbers.
- Each row has exactly 5 numbers and 4 nulls (15 numbers total per ticket).
- Column number ranges:
  - Col 0: 1–9
  - Col 1: 10–19
  - Col 2: 20–29
  - Col 3: 30–39
  - Col 4: 40–49
  - Col 5: 50–59
  - Col 6: 60–69
  - Col 7: 70–79
  - Col 8: 80–90
- If there are multiple tickets in the image, list them in order (top to bottom, left to right).

Return a JSON array matching this exact structure:
[
  {
    "name": "Ticket 1",
    "grid": [
      [null, 12, null, 34, null, 51, 63, null, 82],
      [4, null, 25, null, 47, null, 68, 74, null],
      [9, 18, null, 39, 49, null, null, null, 90]
    ]
  }
]`;

  const SAMPLE_TICKETS = [
    {
      id: 'sample-a01',
      name: 'A01',
      grid: [
        [1, null, 25, 33, null, 57, null, 77, null],
        [null, 17, null, 37, null, 58, null, 78, 81],
        [4, null, 28, null, 46, null, 65, null, 85],
      ],
    },
    {
      id: 'sample-a02',
      name: 'A02',
      grid: [
        [null, 14, 21, null, 42, null, 61, null, 88],
        [6, null, 29, 35, null, 54, null, 72, null],
        [9, 19, null, 38, null, 59, 67, null, null],
      ],
    },
  ];

  // App state
  let state = {
    tickets: [],
    calledHistory: [], // ordered array of numbers called
    manualMarks: [],   // optional direct cell taps if user taps a number directly
    achievedClaims: {}, // { [claimKey]: true } to trigger toast only once
    showExtraClaims: true,
  };

  let editingTicketId = null;
  let wakeLock = null;
  let bannerTimer = null;

  // DOM refs
  const callForm = document.getElementById('callForm');
  const numberInput = document.getElementById('numberInput');
  const undoBtn = document.getElementById('undoBtn');
  const calledStatsBtn = document.getElementById('calledStatsBtn');
  const calledCount = document.getElementById('calledCount');
  const recentStrip = document.getElementById('recentStrip');
  const boardDrawer = document.getElementById('boardDrawer');
  const boardGrid = document.getElementById('boardGrid');
  const resetMarksBtn = document.getElementById('resetMarksBtn');
  const wakeLockBtn = document.getElementById('wakeLockBtn');
  const claimBanner = document.getElementById('claimBanner');

  const emptyState = document.getElementById('emptyState');
  const ticketsToolbar = document.getElementById('ticketsToolbar');
  const ticketSummary = document.getElementById('ticketSummary');
  const toggleExtrasBtn = document.getElementById('toggleExtrasBtn');
  const ticketsList = document.getElementById('ticketsList');
  const clearAllTicketsBtn = document.getElementById('clearAllTicketsBtn');

  const openImportBtn = document.getElementById('openImportBtn');
  const emptyAddBtn = document.getElementById('emptyAddBtn');
  const loadDemoBtn = document.getElementById('loadDemoBtn');
  const importModal = document.getElementById('importModal');
  const copyPromptBtn = document.getElementById('copyPromptBtn');
  const jsonInput = document.getElementById('jsonInput');
  const importError = document.getElementById('importError');
  const importSubmitBtn = document.getElementById('importSubmitBtn');
  const manualAddBtn = document.getElementById('manualAddBtn');

  const editModal = document.getElementById('editModal');
  const editTicketName = document.getElementById('editTicketName');
  const editGrid = document.getElementById('editGrid');
  const editValidationMsg = document.getElementById('editValidationMsg');
  const deleteTicketBtn = document.getElementById('deleteTicketBtn');
  const saveEditBtn = document.getElementById('saveEditBtn');

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.tickets)) {
          state = {
            tickets: parsed.tickets,
            calledHistory: Array.isArray(parsed.calledHistory) ? parsed.calledHistory : [],
            manualMarks: Array.isArray(parsed.manualMarks) ? parsed.manualMarks : [],
            achievedClaims: parsed.achievedClaims || {},
            showExtraClaims: parsed.showExtraClaims !== false,
          };
        }
      }
    } catch {
      // Ignore corrupted localStorage
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function getMarkedSet() {
    return new Set([...state.calledHistory, ...state.manualMarks]);
  }

  function colRange(colIdx) {
    if (colIdx === 0) return [1, 9];
    if (colIdx === 8) return [80, 90];
    return [colIdx * 10, colIdx * 10 + 9];
  }

  function validateTicket(ticket) {
    const issues = [];
    const invalidCells = new Set(); // "r-c"
    const seen = new Set();

    if (!Array.isArray(ticket.grid) || ticket.grid.length !== 3) {
      issues.push('Grid must have 3 rows.');
      return { issues, invalidCells };
    }

    let totalNums = 0;
    for (let r = 0; r < 3; r++) {
      const row = ticket.grid[r];
      if (!Array.isArray(row) || row.length !== 9) {
        issues.push(`Row ${r + 1} must have 9 columns.`);
        continue;
      }
      let rowCount = 0;
      for (let c = 0; c < 9; c++) {
        const val = row[c];
        if (val === null || val === undefined || val === '') continue;
        rowCount++;
        totalNums++;
        const [min, max] = colRange(c);
        if (!Number.isInteger(val) || val < min || val > max) {
          invalidCells.add(`${r}-${c}`);
          issues.push(`${val} in row ${r + 1} col ${c + 1} should be ${min}–${max}.`);
        }
        if (seen.has(val)) {
          invalidCells.add(`${r}-${c}`);
          issues.push(`Duplicate number ${val}.`);
        }
        seen.add(val);
      }
      if (rowCount !== 5) {
        issues.push(`Row ${r + 1} has ${rowCount} numbers (expected 5).`);
      }
    }

    if (totalNums !== 15) {
      issues.push(`Total ${totalNums} numbers (expected 15).`);
    }

    return { issues, invalidCells };
  }

  function evaluateClaims(ticket, markedSet) {
    const rowNums = [[], [], []];
    const bandNums = [[], [], []]; // 0: cols 0-2 (Breakfast), 1: cols 3-5 (Lunch), 2: cols 6-8 (Dinner)
    let totalMarked = 0;
    let totalNumbers = 0;

    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 9; c++) {
        const val = ticket.grid[r]?.[c];
        if (Number.isInteger(val)) {
          totalNumbers++;
          rowNums[r].push(val);
          bandNums[Math.floor(c / 3)].push(val);
          if (markedSet.has(val)) {
            totalMarked++;
          }
        }
      }
    }

    const allMarked = (nums) => nums.length > 0 && nums.every((n) => markedSet.has(n));

    const fourCorners =
      rowNums[0].length >= 5 &&
      rowNums[2].length >= 5 &&
      allMarked([rowNums[0][0], rowNums[0][4], rowNums[2][0], rowNums[2][4]]);

    const star =
      fourCorners &&
      rowNums[1].length >= 3 &&
      markedSet.has(rowNums[1][2]);

    const pyramid =
      rowNums[0].length >= 5 &&
      rowNums[1].length >= 5 &&
      rowNums[2].length >= 5 &&
      allMarked([
        rowNums[0][2],
        rowNums[1][1],
        rowNums[1][3],
        rowNums[2][0],
        rowNums[2][2],
        rowNums[2][4],
      ]);

    return {
      totalMarked,
      totalNumbers,
      early5: totalMarked >= 5,
      topLine: allMarked(rowNums[0]),
      midLine: allMarked(rowNums[1]),
      botLine: allMarked(rowNums[2]),
      fourCorners,
      star,
      breakfast: allMarked(bandNums[0]),
      lunch: allMarked(bandNums[1]),
      dinner: allMarked(bandNums[2]),
      pyramid,
      fullHouse: totalNumbers > 0 && totalMarked === totalNumbers,
    };
  }

  function showClaimBanner(message) {
    claimBanner.textContent = message;
    claimBanner.classList.remove('hidden');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => {
      claimBanner.classList.add('hidden');
    }, 5000);
  }

  function checkNewClaims(markedSet) {
    const claimLabels = [
      ['early5', 'Early 5', false],
      ['topLine', 'Top Line', false],
      ['midLine', 'Middle Line', false],
      ['botLine', 'Bottom Line', false],
      ['fourCorners', 'Four Corners', true],
      ['star', 'Star', true],
      ['breakfast', 'Breakfast', true],
      ['lunch', 'Lunch', true],
      ['dinner', 'Dinner', true],
      ['pyramid', 'Pyramid', true],
      ['fullHouse', 'FULL HOUSE! 🎉', false],
    ];

    const newHits = [];
    for (const ticket of state.tickets) {
      const res = evaluateClaims(ticket, markedSet);
      for (const [key, label, isExtra] of claimLabels) {
        if (isExtra && !state.showExtraClaims) continue;
        const claimId = `${ticket.id}:${key}`;
        if (res[key] && !state.achievedClaims[claimId]) {
          state.achievedClaims[claimId] = true;
          newHits.push(`${ticket.name}: ${label}`);
        }
      }
    }

    if (newHits.length > 0) {
      saveState();
      showClaimBanner(`Claim Ready — ${newHits.join(' • ')}`);
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
    }
  }

  function renderCallerBar(markedSet) {
    calledCount.textContent = String(state.calledHistory.length);
    undoBtn.disabled = state.calledHistory.length === 0;

    // Recent strip (newest first)
    recentStrip.innerHTML = '';
    if (state.calledHistory.length === 0) {
      const hint = document.createElement('span');
      hint.className = 'muted-hint';
      hint.textContent = 'No numbers called yet.';
      recentStrip.appendChild(hint);
    } else {
      const recent = [...state.calledHistory].reverse().slice(0, 15);
      recent.forEach((num, idx) => {
        const chip = document.createElement('span');
        chip.className = idx === 0 ? 'num-chip latest' : 'num-chip';
        chip.textContent = String(num);
        recentStrip.appendChild(chip);
      });
    }

    // 1-90 board
    boardGrid.innerHTML = '';
    for (let n = 1; n <= 90; n++) {
      const cell = document.createElement('div');
      cell.className = markedSet.has(n) ? 'board-cell called' : 'board-cell';
      cell.textContent = String(n);
      boardGrid.appendChild(cell);
    }
  }

  function renderTickets() {
    const markedSet = getMarkedSet();
    renderCallerBar(markedSet);

    if (state.tickets.length === 0) {
      emptyState.classList.remove('hidden');
      ticketsToolbar.classList.add('hidden');
      ticketsList.innerHTML = '';
      return;
    }

    emptyState.classList.add('hidden');
    ticketsToolbar.classList.remove('hidden');
    ticketSummary.textContent = `${state.tickets.length} ticket${state.tickets.length === 1 ? '' : 's'} loaded`;
    toggleExtrasBtn.textContent = `Extra Claims: ${state.showExtraClaims ? 'On' : 'Off'}`;

    ticketsList.innerHTML = '';
    for (const ticket of state.tickets) {
      const { issues, invalidCells } = validateTicket(ticket);
      const claims = evaluateClaims(ticket, markedSet);

      const card = document.createElement('article');
      card.className = claims.fullHouse ? 'ticket-card full-house' : 'ticket-card';

      // Header
      const header = document.createElement('div');
      header.className = 'ticket-header';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'ticket-title-group';

      const nameEl = document.createElement('span');
      nameEl.className = 'ticket-name';
      nameEl.textContent = ticket.name || 'Ticket';

      const progEl = document.createElement('span');
      progEl.className = 'ticket-progress';
      progEl.textContent = `${claims.totalMarked}/${claims.totalNumbers}`;

      titleGroup.append(nameEl, progEl);

      const actions = document.createElement('div');
      actions.className = 'ticket-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'mini-btn';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => openEditModal(ticket.id));

      actions.appendChild(editBtn);
      header.append(titleGroup, actions);
      card.appendChild(header);

      // Badges
      const badges = document.createElement('div');
      badges.className = 'ticket-badges';
      const badgeDefs = [
        ['Early 5', claims.early5],
        ['Top', claims.topLine],
        ['Mid', claims.midLine],
        ['Bot', claims.botLine],
        ...(state.showExtraClaims
          ? [
              ['Corners', claims.fourCorners],
              ['Star', claims.star],
              ['Breakfast', claims.breakfast],
              ['Lunch', claims.lunch],
              ['Dinner', claims.dinner],
              ['Pyramid', claims.pyramid],
            ]
          : []),
        ['Full House', claims.fullHouse],
      ];
      for (const [label, won] of badgeDefs) {
        const b = document.createElement('span');
        b.className = won ? 'badge won' : 'badge';
        b.textContent = won ? `✓ ${label}` : label;
        badges.appendChild(b);
      }
      if (issues.length > 0) {
        const warn = document.createElement('span');
        warn.className = 'badge warn';
        warn.textContent = `⚠ Check (${issues.length})`;
        warn.title = issues.join(' ');
        warn.addEventListener('click', () => openEditModal(ticket.id));
        badges.appendChild(warn);
      }
      card.appendChild(badges);

      // 3x9 Grid
      const gridEl = document.createElement('div');
      gridEl.className = 'ticket-grid';

      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 9; c++) {
          const val = ticket.grid[r]?.[c];
          const cell = document.createElement('div');
          if (!Number.isInteger(val)) {
            cell.className = 'cell blank';
          } else {
            const isMarked = markedSet.has(val);
            const isInvalid = invalidCells.has(`${r}-${c}`);
            cell.className = `cell num${isMarked ? ' marked' : ''}${isInvalid ? ' invalid' : ''}`;
            cell.textContent = String(val);
            cell.addEventListener('click', () => toggleManualNumber(val));
          }
          gridEl.appendChild(cell);
        }
      }

      card.appendChild(gridEl);
      ticketsList.appendChild(card);
    }
  }

  function callNumber(num) {
    if (!Number.isInteger(num) || num < 1 || num > 90) return;
    if (!state.calledHistory.includes(num)) {
      state.calledHistory.push(num);
      saveState();
      checkNewClaims(getMarkedSet());
      renderTickets();
    }
  }

  function toggleManualNumber(num) {
    const inHistory = state.calledHistory.includes(num);
    const inManual = state.manualMarks.includes(num);
    if (inHistory) {
      state.calledHistory = state.calledHistory.filter((n) => n !== num);
    } else if (inManual) {
      state.manualMarks = state.manualMarks.filter((n) => n !== num);
    } else {
      state.manualMarks.push(num);
    }
    saveState();
    checkNewClaims(getMarkedSet());
    renderTickets();
  }

  function parseGeminiJson(rawText) {
    let cleaned = rawText.trim();
    // Strip markdown code fences if present
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    // If extra prose surrounds the JSON, extract outermost [...] or {...}
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');

    if (firstBracket !== -1 && lastBracket > firstBracket && (firstBrace === -1 || firstBracket < firstBrace)) {
      cleaned = cleaned.slice(firstBracket, lastBracket + 1);
    } else if (firstBrace !== -1 && lastBrace > firstBrace) {
      cleaned = cleaned.slice(firstBrace, lastBrace + 1);
    }

    const parsed = JSON.parse(cleaned);
    const list = Array.isArray(parsed) ? parsed : [parsed];

    return list.map((item, idx) => {
      if (!item || !Array.isArray(item.grid)) {
        throw new Error(`Item ${idx + 1} is missing a "grid" array.`);
      }
      const normalizedGrid = [0, 1, 2].map((r) =>
        [0, 1, 2, 3, 4, 5, 6, 7, 8].map((c) => {
          const val = item.grid[r]?.[c];
          if (val === null || val === undefined || val === '') return null;
          const n = Number(val);
          return Number.isInteger(n) ? n : null;
        })
      );
      return {
        id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: String(item.name || `Ticket ${state.tickets.length + idx + 1}`).trim(),
        grid: normalizedGrid,
      };
    });
  }

  function openModal(modal) {
    modal.classList.remove('hidden');
  }

  function closeModal(modal) {
    modal.classList.add('hidden');
  }

  function openEditModal(ticketId) {
    const ticket = state.tickets.find((t) => t.id === ticketId);
    if (!ticket) return;
    editingTicketId = ticketId;
    editTicketName.value = ticket.name;
    editGrid.innerHTML = '';

    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 9; c++) {
        const input = document.createElement('input');
        input.type = 'number';
        input.inputMode = 'numeric';
        input.className = 'edit-cell-input';
        input.dataset.row = String(r);
        input.dataset.col = String(c);
        const val = ticket.grid[r]?.[c];
        input.value = Number.isInteger(val) ? String(val) : '';
        input.addEventListener('input', refreshEditValidation);
        editGrid.appendChild(input);
      }
    }

    refreshEditValidation();
    openModal(editModal);
  }

  function readEditGrid() {
    const grid = [
      Array(9).fill(null),
      Array(9).fill(null),
      Array(9).fill(null),
    ];
    editGrid.querySelectorAll('.edit-cell-input').forEach((inp) => {
      const r = Number(inp.dataset.row);
      const c = Number(inp.dataset.col);
      const raw = inp.value.trim();
      if (raw !== '') {
        const n = Number(raw);
        grid[r][c] = Number.isInteger(n) ? n : null;
      }
    });
    return grid;
  }

  function refreshEditValidation() {
    const { issues } = validateTicket({ grid: readEditGrid() });
    if (issues.length === 0) {
      editValidationMsg.classList.add('hidden');
      editValidationMsg.textContent = '';
    } else {
      editValidationMsg.classList.remove('hidden');
      editValidationMsg.textContent = issues.slice(0, 3).join(' ');
    }
  }

  // Event Listeners
  callForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const num = Number(numberInput.value.trim());
    if (Number.isInteger(num) && num >= 1 && num <= 90) {
      callNumber(num);
      numberInput.value = '';
      numberInput.focus();
    }
  });

  undoBtn.addEventListener('click', () => {
    if (state.calledHistory.length === 0) return;
    state.calledHistory.pop();
    saveState();
    renderTickets();
  });

  calledStatsBtn.addEventListener('click', () => {
    const isHidden = boardDrawer.classList.toggle('hidden');
    calledStatsBtn.setAttribute('aria-expanded', String(!isHidden));
  });

  resetMarksBtn.addEventListener('click', () => {
    if (!confirm('Clear all marked numbers and start a fresh game with your current tickets?')) return;
    state.calledHistory = [];
    state.manualMarks = [];
    state.achievedClaims = {};
    saveState();
    renderTickets();
  });

  toggleExtrasBtn.addEventListener('click', () => {
    state.showExtraClaims = !state.showExtraClaims;
    saveState();
    renderTickets();
  });

  clearAllTicketsBtn.addEventListener('click', () => {
    if (!confirm('Delete all tickets and reset the game?')) return;
    state.tickets = [];
    state.calledHistory = [];
    state.manualMarks = [];
    state.achievedClaims = {};
    saveState();
    renderTickets();
  });

  openImportBtn.addEventListener('click', () => {
    importError.classList.add('hidden');
    openModal(importModal);
  });

  emptyAddBtn.addEventListener('click', () => {
    importError.classList.add('hidden');
    openModal(importModal);
  });

  loadDemoBtn.addEventListener('click', () => {
    state.tickets = JSON.parse(JSON.stringify(SAMPLE_TICKETS));
    saveState();
    renderTickets();
  });

  copyPromptBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(GEMINI_PROMPT);
      copyPromptBtn.textContent = '✓ Prompt Copied!';
      setTimeout(() => {
        copyPromptBtn.textContent = '📋 Copy Gemini Prompt';
      }, 2000);
    } catch {
      alert('Could not auto-copy. Please allow clipboard access.');
    }
  });

  importSubmitBtn.addEventListener('click', () => {
    importError.classList.add('hidden');
    const raw = jsonInput.value.trim();
    if (!raw) {
      importError.textContent = 'Paste the JSON from Gemini first.';
      importError.classList.remove('hidden');
      return;
    }

    try {
      const newTickets = parseGeminiJson(raw);
      state.tickets.push(...newTickets);
      saveState();
      jsonInput.value = '';
      closeModal(importModal);
      checkNewClaims(getMarkedSet());
      renderTickets();
    } catch (err) {
      importError.textContent = `Invalid JSON: ${err.message}`;
      importError.classList.remove('hidden');
    }
  });

  manualAddBtn.addEventListener('click', () => {
    const blankTicket = {
      id: `t-${Date.now()}`,
      name: `Ticket ${state.tickets.length + 1}`,
      grid: [
        Array(9).fill(null),
        Array(9).fill(null),
        Array(9).fill(null),
      ],
    };
    state.tickets.push(blankTicket);
    saveState();
    closeModal(importModal);
    renderTickets();
    openEditModal(blankTicket.id);
  });

  saveEditBtn.addEventListener('click', () => {
    const ticket = state.tickets.find((t) => t.id === editingTicketId);
    if (!ticket) return;
    ticket.name = editTicketName.value.trim() || 'Ticket';
    ticket.grid = readEditGrid();
    saveState();
    closeModal(editModal);
    checkNewClaims(getMarkedSet());
    renderTickets();
  });

  deleteTicketBtn.addEventListener('click', () => {
    state.tickets = state.tickets.filter((t) => t.id !== editingTicketId);
    saveState();
    closeModal(editModal);
    renderTickets();
  });

  document.querySelectorAll('[data-close-modal]').forEach((el) => {
    el.addEventListener('click', () => {
      const targetId = el.getAttribute('data-close-modal');
      closeModal(document.getElementById(targetId));
    });
  });

  wakeLockBtn.addEventListener('click', async () => {
    if (!('wakeLock' in navigator)) {
      alert('Screen Wake Lock is not supported on this browser.');
      return;
    }
    try {
      if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
        wakeLockBtn.textContent = '☀️ Awake: Off';
        wakeLockBtn.classList.remove('active');
      } else {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLockBtn.textContent = '☀️ Awake: On';
        wakeLockBtn.classList.add('active');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
          wakeLockBtn.textContent = '☀️ Awake: Off';
          wakeLockBtn.classList.remove('active');
        });
      }
    } catch {
      alert('Could not enable screen wake lock.');
    }
  });

  // Init
  loadState();
  renderTickets();
})();
