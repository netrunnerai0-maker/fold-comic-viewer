const PREFS_STORAGE_KEY = "fold_comic_prefs_v1";
const PROGRESS_KEY_PREFIX = "fold_comic_progress_";
const IMAGE_EXT_REGEX = /\.(jpe?g|png|webp)$/i;
const ARCHIVE_EXT_REGEX = /\.(zip|cbz)$/i;
const PRELOAD_RADIUS = 2;

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base"
});

const state = {
  playlist: [], // Natural Sort된 File 배열 (여러 권 / 폴더 선택)
  currentVolIndex: -1, // 현재 재생목록 인덱스
  isSwitchingVolume: false,
  fileKey: "",
  fileName: "",
  entries: [], // 정렬된 JSZipObject 배열 (이미지만)
  currentPage: 0, // 0-based 현재 기준 페이지
  currentSpread: [], // 현재 화면에 표시 중인 페이지 인덱스 배열 (1장 또는 2장)
  viewMode: "double", // "double" (2쪽 자동) | "single" (1쪽 고정)
  autoSpread: true, // true: 가로 이미지(naturalWidth > naturalHeight) 자동 단독 표시
  coverOffset: true, // true: 1p 단독 후 2-3, 4-5 / false: 1-2, 3-4
  direction: "rtl", // "rtl" (우->좌 일본만화) | "ltr" (좌->우 한국만화)
  hudVisible: false,
  renderToken: 0,
  urlCache: new Map(), // pageIndex -> objectUrl
  pendingLoads: new Map(), // pageIndex -> Promise<string>
  pageDimensions: new Map(), // pageIndex -> { width, height, isLandscape }
  toastTimer: null
};

/* ==================== PREFERENCES & PROGRESS ==================== */
function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed.viewMode === "single" || parsed.viewMode === "double") {
      state.viewMode = parsed.viewMode;
    }
    if (typeof parsed.autoSpread === "boolean") {
      state.autoSpread = parsed.autoSpread;
    }
    if (typeof parsed.coverOffset === "boolean") {
      state.coverOffset = parsed.coverOffset;
    }
    if (parsed.direction === "rtl" || parsed.direction === "ltr") {
      state.direction = parsed.direction;
    }
  } catch (_) {}
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        viewMode: state.viewMode,
        autoSpread: state.autoSpread,
        coverOffset: state.coverOffset,
        direction: state.direction
      })
    );
  } catch (_) {}
}

function makeFileKey(file) {
  return `${PROGRESS_KEY_PREFIX}${file.name}__${file.size}`;
}

function loadSavedProgress(fileKey, totalPages) {
  try {
    const raw = localStorage.getItem(fileKey);
    const parsed = parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < totalPages) {
      return parsed;
    }
  } catch (_) {}
  return 0;
}

function saveProgress() {
  if (!state.fileKey || state.entries.length === 0) return;
  try {
    localStorage.setItem(state.fileKey, String(state.currentPage));
  } catch (_) {}
}

/* ==================== MEMORY MANAGEMENT (LAZY UNZIP) ==================== */
function revokeAllUrls() {
  state.urlCache.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch (_) {}
  });
  state.urlCache.clear();
  state.pendingLoads.clear();
  state.pageDimensions.clear();
}

function getKeepRange(spreadIndices) {
  const total = state.entries.length;
  if (total === 0 || spreadIndices.length === 0) return { min: 0, max: -1 };
  const first = spreadIndices[0];
  const last = spreadIndices[spreadIndices.length - 1];
  return {
    min: Math.max(0, first - PRELOAD_RADIUS),
    max: Math.min(total - 1, last + PRELOAD_RADIUS)
  };
}

function evictOutsideRange(minIdx, maxIdx) {
  for (const [idx, url] of state.urlCache.entries()) {
    if (idx < minIdx || idx > maxIdx) {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
      state.urlCache.delete(idx);
    }
  }
}

function getMimeType(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function measureImageUrl(objectUrl) {
  return new Promise((resolve) => {
    if (!objectUrl) {
      resolve({ width: 0, height: 0, isLandscape: false });
      return;
    }
    const probe = new Image();
    probe.onload = () => {
      const w = probe.naturalWidth || 0;
      const h = probe.naturalHeight || 0;
      resolve({ width: w, height: h, isLandscape: w > h });
    };
    probe.onerror = () => {
      resolve({ width: 0, height: 0, isLandscape: false });
    };
    probe.src = objectUrl;
  });
}

async function ensurePageDimension(pageIndex, keepMin, keepMax) {
  if (pageIndex < 0 || pageIndex >= state.entries.length) {
    return { width: 0, height: 0, isLandscape: false };
  }
  if (state.pageDimensions.has(pageIndex)) {
    return state.pageDimensions.get(pageIndex);
  }
  const url = await loadPageUrl(pageIndex, keepMin, keepMax);
  const dim = await measureImageUrl(url);
  if (dim.width > 0 && dim.height > 0) {
    state.pageDimensions.set(pageIndex, dim);
  }
  return dim;
}

function loadPageUrl(pageIndex, keepMin, keepMax) {
  if (pageIndex < 0 || pageIndex >= state.entries.length) {
    return Promise.resolve("");
  }
  if (state.urlCache.has(pageIndex)) {
    return Promise.resolve(state.urlCache.get(pageIndex));
  }
  if (state.pendingLoads.has(pageIndex)) {
    return state.pendingLoads.get(pageIndex);
  }

  const entry = state.entries[pageIndex];
  const activeFileKey = state.fileKey;

  const promise = entry
    .async("uint8array")
    .then((bytes) => {
      const blob = new Blob([bytes], { type: getMimeType(entry.name) });
      const objectUrl = URL.createObjectURL(blob);

      // 파일이 바뀌었거나 현재 유지 범위를 이미 벗어났다면 즉시 메모리 해제
      const activeSpread = state.currentSpread.length > 0
        ? state.currentSpread
        : [state.currentPage];
      const { min, max } = getKeepRange(activeSpread);
      const finalMin = Math.min(min, keepMin);
      const finalMax = Math.max(max, keepMax);

      if (state.fileKey !== activeFileKey || (pageIndex < finalMin || pageIndex > finalMax)) {
        URL.revokeObjectURL(objectUrl);
        return "";
      }

      if (state.urlCache.has(pageIndex)) {
        URL.revokeObjectURL(objectUrl);
        return state.urlCache.get(pageIndex);
      }

      state.urlCache.set(pageIndex, objectUrl);
      return objectUrl;
    })
    .catch(() => "")
    .finally(() => {
      state.pendingLoads.delete(pageIndex);
    });

  state.pendingLoads.set(pageIndex, promise);
  return promise;
}

/* ==================== SPREAD & NAVIGATION LOGIC ==================== */
function getStaticSpreadPages(pageIndex) {
  const total = state.entries.length;
  if (total === 0) return [];

  const clamped = Math.max(0, Math.min(total - 1, pageIndex));
  if (state.viewMode === "single") {
    return [clamped];
  }

  if (state.coverOffset) {
    // 1페이지(index 0) 단독 표지, 이후 2-3(1,2), 4-5(3,4) ...
    if (clamped === 0) return [0];
    const start = clamped % 2 === 1 ? clamped : clamped - 1;
    return start + 1 < total ? [start, start + 1] : [start];
  }

  // 표지 오프셋 OFF: 1-2(0,1), 3-4(2,3) ...
  const start = clamped % 2 === 0 ? clamped : clamped - 1;
  return start + 1 < total ? [start, start + 1] : [start];
}

async function resolveSpreadAt(pageIndex, { alignBackward = false } = {}) {
  const total = state.entries.length;
  if (total === 0) return [];

  const clamped = Math.max(0, Math.min(total - 1, pageIndex));
  if (state.viewMode === "single") {
    return [clamped];
  }

  if (!state.autoSpread) {
    return getStaticSpreadPages(clamped);
  }

  const keepMin = Math.max(0, clamped - PRELOAD_RADIUS);
  const keepMax = Math.min(total - 1, clamped + PRELOAD_RADIUS);

  if (alignBackward) {
    // 이전 페이지(clamped)를 끝점으로 하는 스프레드 계산
    if (state.coverOffset && clamped === 0) return [0];

    const endDim = await ensurePageDimension(clamped, keepMin, keepMax);
    if (endDim.isLandscape) return [clamped];

    const prevIdx = clamped - 1;
    if (prevIdx < 0) return [clamped];
    if (state.coverOffset && prevIdx === 0) return [clamped];

    const prevDim = await ensurePageDimension(prevIdx, keepMin, keepMax);
    if (prevDim.isLandscape) return [clamped];

    return [prevIdx, clamped];
  }

  // 기준 페이지(clamped)에서 시작하는 스프레드 계산
  if (state.coverOffset && clamped === 0) return [0];

  const firstDim = await ensurePageDimension(clamped, keepMin, keepMax);
  if (firstDim.isLandscape) return [clamped];

  const nextIdx = clamped + 1;
  if (nextIdx >= total) return [clamped];

  const nextDim = await ensurePageDimension(nextIdx, keepMin, keepMax);
  if (nextDim.isLandscape) return [clamped];

  return [clamped, nextIdx];
}

function goNext() {
  if (state.entries.length === 0 || state.isSwitchingVolume) return;
  const spread = state.currentSpread.length > 0
    ? state.currentSpread
    : [state.currentPage];
  const last = spread[spread.length - 1];
  if (last + 1 < state.entries.length) {
    goToPage(last + 1, { alignBackward: false });
    return;
  }

  // 다음 권 자동 이어보기
  if (state.currentVolIndex >= 0 && state.currentVolIndex + 1 < state.playlist.length) {
    const nextIdx = state.currentVolIndex + 1;
    const nextFile = state.playlist[nextIdx];
    const nextTitle = formatVolumeTitle(nextFile.name);
    state.currentVolIndex = nextIdx;
    openComicFile(nextFile, {
      startMode: "first",
      customToast: `다음 권: ${nextTitle}`
    });
    return;
  }

  showToast("마지막 페이지입니다");
}

function goPrev() {
  if (state.entries.length === 0 || state.isSwitchingVolume) return;
  const spread = state.currentSpread.length > 0
    ? state.currentSpread
    : [state.currentPage];
  const first = spread[0];
  if (first - 1 >= 0) {
    goToPage(first - 1, { alignBackward: true });
    return;
  }

  // 이전 권 마지막 페이지로 이동
  if (state.currentVolIndex > 0 && state.playlist[state.currentVolIndex - 1]) {
    const prevIdx = state.currentVolIndex - 1;
    const prevFile = state.playlist[prevIdx];
    const prevTitle = formatVolumeTitle(prevFile.name);
    state.currentVolIndex = prevIdx;
    openComicFile(prevFile, {
      startMode: "last",
      customToast: `이전 권: ${prevTitle}`
    });
    return;
  }

  showToast("첫 페이지입니다");
}

async function goToPage(pageIndex, { alignBackward = false } = {}) {
  if (state.entries.length === 0) return;
  const token = ++state.renderToken;
  const clamped = Math.max(0, Math.min(state.entries.length - 1, pageIndex));

  const spread = await resolveSpreadAt(clamped, { alignBackward });
  if (token !== state.renderToken) return;

  state.currentSpread = spread;
  state.currentPage = spread[0];
  saveProgress();
  await renderSpread(spread, token);
}

/* ==================== RENDERING ==================== */
async function renderSpread(spread, token) {
  const { min, max } = getKeepRange(spread);

  // 범위 밖 ObjectURL 즉시 해제
  evictOutsideRange(min, max);
  updateHudUI(spread);

  const spreadContainer = document.getElementById("spread-container");
  const imgLeft = document.getElementById("img-left");
  const imgRight = document.getElementById("img-right");

  const urls = await Promise.all(
    spread.map((idx) => loadPageUrl(idx, min, max))
  );

  // 빠르게 넘긴 경우 최신 렌더만 반영
  if (token !== state.renderToken) return;

  if (spread.length === 1) {
    spreadContainer.classList.remove("is-double");
    spreadContainer.classList.add("is-single");
    imgLeft.src = urls[0] || "";
    imgRight.removeAttribute("src");
  } else {
    spreadContainer.classList.remove("is-single");
    spreadContainer.classList.add("is-double");
    if (state.direction === "rtl") {
      // 우->좌 (일본만화): 앞 페이지가 오른쪽, 다음 페이지가 왼쪽
      imgRight.src = urls[0] || "";
      imgLeft.src = urls[1] || "";
    } else {
      // 좌->우 (한국만화): 앞 페이지가 왼쪽, 다음 페이지가 오른쪽
      imgLeft.src = urls[0] || "";
      imgRight.src = urls[1] || "";
    }
  }

  // 앞뒤 2장 백그라운드 프리로드 + 비율 캐싱
  for (let i = min; i <= max; i += 1) {
    if (!spread.includes(i)) {
      if (!state.urlCache.has(i)) {
        loadPageUrl(i, min, max).then((url) => {
          if (url && !state.pageDimensions.has(i)) {
            measureImageUrl(url).then((dim) => {
              if (dim.width > 0 && dim.height > 0) {
                state.pageDimensions.set(i, dim);
              }
            });
          }
        });
      }
    }
  }
}

function updateHudUI(spread = state.currentSpread) {
  const total = state.entries.length;
  const volIndicatorEl = document.getElementById("vol-indicator");
  const fileTitleEl = document.getElementById("file-title");
  const pageIndicatorEl = document.getElementById("page-indicator");
  const sliderEl = document.getElementById("page-slider");
  const sliderCurrentEl = document.getElementById("slider-current");
  const sliderTotalEl = document.getElementById("slider-total");

  const btnView = document.getElementById("btn-toggle-view");
  const labelView = document.getElementById("label-view");
  const btnAutoSpread = document.getElementById("btn-toggle-autospread");
  const labelAutoSpread = document.getElementById("label-autospread");
  const btnCover = document.getElementById("btn-toggle-cover");
  const labelCover = document.getElementById("label-cover");
  const btnDir = document.getElementById("btn-toggle-dir");
  const labelDir = document.getElementById("label-dir");

  if (volIndicatorEl) {
    if (state.playlist.length > 0 && state.currentVolIndex >= 0) {
      volIndicatorEl.textContent = `${state.currentVolIndex + 1}/${state.playlist.length}권`;
      volIndicatorEl.hidden = false;
    } else {
      volIndicatorEl.hidden = true;
    }
  }

  if (fileTitleEl) fileTitleEl.textContent = state.fileName || "";

  let spreadLabel = "0";
  if (spread.length === 1) {
    spreadLabel = `${spread[0] + 1}`;
  } else if (spread.length === 2) {
    spreadLabel = `${spread[0] + 1}-${spread[1] + 1}`;
  }

  if (pageIndicatorEl) pageIndicatorEl.textContent = `${spreadLabel} / ${total}`;
  if (sliderEl) {
    sliderEl.max = String(Math.max(1, total));
    sliderEl.value = String(total > 0 ? state.currentPage + 1 : 1);
  }
  if (sliderCurrentEl) sliderCurrentEl.textContent = `${state.currentPage + 1}p`;
  if (sliderTotalEl) sliderTotalEl.textContent = `${total}p`;

  const isDouble = state.viewMode === "double";

  if (btnView && labelView) {
    btnView.classList.toggle("is-active", isDouble);
    labelView.textContent = isDouble ? "2쪽 자동" : "1쪽 고정";
  }

  if (btnAutoSpread && labelAutoSpread) {
    btnAutoSpread.disabled = !isDouble;
    btnAutoSpread.classList.toggle("is-active", isDouble && state.autoSpread);
    labelAutoSpread.textContent = state.autoSpread ? "ON" : "OFF";
  }

  if (btnCover && labelCover) {
    btnCover.disabled = !isDouble;
    btnCover.classList.toggle("is-active", isDouble && state.coverOffset);
    labelCover.textContent = state.coverOffset ? "ON" : "OFF";
  }

  if (btnDir && labelDir) {
    const isRtl = state.direction === "rtl";
    btnDir.classList.toggle("is-active", isRtl);
    labelDir.textContent = isRtl ? "우→좌 (일만)" : "좌→우 (한만)";
  }
}

function setHudVisible(visible) {
  state.hudVisible = visible;
  document.getElementById("hud-top")?.classList.toggle("is-hidden", !visible);
  document.getElementById("hud-bottom")?.classList.toggle("is-hidden", !visible);
}

function setLoading(visible, message = "압축 파일 읽는 중...") {
  const overlay = document.getElementById("loading-overlay");
  const textEl = document.getElementById("loading-text");
  if (textEl) textEl.textContent = message;
  if (overlay) overlay.hidden = !visible;
}

function showToast(message) {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add("is-visible");
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.classList.remove("is-visible");
  }, 1800);
}

/* ==================== FULLSCREEN API ==================== */
function getFullscreenElement() {
  return (
    document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.msFullscreenElement ||
    null
  );
}

function updateFullscreenButton() {
  const btn = document.getElementById("btn-fullscreen");
  if (!btn) return;
  const active = Boolean(getFullscreenElement());
  btn.textContent = active ? "전체화면 해제" : "전체화면";
  btn.classList.toggle("is-active-fs", active);
}

async function toggleFullscreen() {
  const docEl = document.documentElement;
  try {
    if (!getFullscreenElement()) {
      const req =
        docEl.requestFullscreen ||
        docEl.webkitRequestFullscreen ||
        docEl.msRequestFullscreen;
      if (req) {
        await req.call(docEl);
      } else {
        showToast("이 브라우저는 전체화면 API를 지원하지 않습니다");
      }
    } else {
      const exit =
        document.exitFullscreen ||
        document.webkitExitFullscreen ||
        document.msExitFullscreen;
      if (exit) {
        await exit.call(document);
      }
    }
  } catch (_) {
    showToast("전체화면 전환에 실패했습니다");
  } finally {
    updateFullscreenButton();
  }
}

/* ==================== ZIP / CBZ PLAYLIST & LOADING ==================== */
function formatVolumeTitle(filename) {
  return String(filename || "").replace(/\.(zip|cbz)$/i, "");
}

function isValidArchiveFile(file) {
  if (!file || !file.name) return false;
  const relPath = file.webkitRelativePath || file.name;
  if (/(^|\/)__MACOSX(\/|$)/i.test(relPath)) return false;
  const segments = relPath.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return false;
  return ARCHIVE_EXT_REGEX.test(file.name);
}

function loadPlaylistFiles(fileList) {
  const archives = Array.from(fileList || []).filter(isValidArchiveFile);
  if (archives.length === 0) {
    showToast("지원하는 .zip / .cbz 파일이 없습니다");
    return;
  }

  // 파일명 기준 Natural Sort (1권, 2권, ..., 10권)
  archives.sort((a, b) => naturalCollator.compare(a.name, b.name));

  state.playlist = archives;
  state.currentVolIndex = 0;

  openComicFile(archives[0], { startMode: "resume" });
}

function isValidImageEntry(entry) {
  if (!entry || entry.dir) return false;
  const path = entry.name || "";
  // __MACOSX 및 숨김 파일/폴더(.*) 제외
  if (/(^|\/)__MACOSX(\/|$)/i.test(path)) return false;
  const segments = path.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return false;
  return IMAGE_EXT_REGEX.test(path);
}

async function openComicFile(file, { startMode = "resume", customToast = "" } = {}) {
  if (!file) return;
  if (typeof JSZip === "undefined") {
    showToast("JSZip 라이브러리를 불러오지 못했습니다");
    return;
  }

  state.isSwitchingVolume = true;

  const welcomeScreen = document.getElementById("welcome-screen");
  const viewerStage = document.getElementById("viewer-stage");
  if (welcomeScreen) welcomeScreen.hidden = true;
  if (viewerStage) viewerStage.hidden = false;

  setLoading(true, "ZIP 목록 분석 중...");
  // 직전 권의 모든 ObjectURL 즉시 해제
  revokeAllUrls();

  try {
    const zip = await JSZip.loadAsync(file);
    const imageEntries = [];

    zip.forEach((_, zipEntry) => {
      if (isValidImageEntry(zipEntry)) {
        imageEntries.push(zipEntry);
      }
    });

    if (imageEntries.length === 0) {
      setLoading(false);
      state.isSwitchingVolume = false;
      if (state.entries.length === 0) {
        if (welcomeScreen) welcomeScreen.hidden = false;
        if (viewerStage) viewerStage.hidden = true;
      }
      showToast("지원하는 이미지(.jpg/.png/.webp)가 없습니다");
      return;
    }

    // Natural Sort (1.jpg, 2.jpg, ..., 10.jpg)
    imageEntries.sort((a, b) => naturalCollator.compare(a.name, b.name));

    state.fileKey = makeFileKey(file);
    state.fileName = formatVolumeTitle(file.name);
    state.entries = imageEntries;

    let targetPage = 0;
    let resumed = false;
    let alignBackward = false;
    if (startMode === "last") {
      targetPage = imageEntries.length - 1;
      alignBackward = true;
    } else if (startMode === "resume") {
      const savedPage = loadSavedProgress(state.fileKey, imageEntries.length);
      targetPage = savedPage;
      resumed = savedPage > 0;
    }

    setHudVisible(false);
    await goToPage(targetPage, { alignBackward });
    setLoading(false);
    state.isSwitchingVolume = false;

    if (customToast) {
      showToast(customToast);
    } else if (resumed) {
      showToast(`이전 위치(${state.currentPage + 1}p)부터 이어봅니다`);
    } else if (state.playlist.length > 1) {
      showToast(`${state.currentVolIndex + 1}/${state.playlist.length}권 · 총 ${imageEntries.length}페이지`);
    } else {
      showToast(`총 ${imageEntries.length}페이지 열림`);
    }
  } catch (err) {
    setLoading(false);
    state.isSwitchingVolume = false;
    if (state.entries.length === 0) {
      if (welcomeScreen) welcomeScreen.hidden = false;
      if (viewerStage) viewerStage.hidden = true;
    }
    showToast("ZIP/CBZ 파일을 열 수 없습니다");
  }
}

/* ==================== EVENTS ==================== */
function bindEvents() {
  const fileInput = document.getElementById("file-input");
  const folderInput = document.getElementById("folder-input");

  const triggerFilePicker = () => {
    if (!fileInput) return;
    fileInput.value = "";
    fileInput.click();
  };

  const triggerFolderPicker = () => {
    if (!folderInput) return;
    folderInput.value = "";
    folderInput.click();
  };

  document.getElementById("btn-open-initial")?.addEventListener("click", triggerFilePicker);
  document.getElementById("btn-open-another")?.addEventListener("click", triggerFilePicker);
  document.getElementById("btn-open-folder-initial")?.addEventListener("click", triggerFolderPicker);
  document.getElementById("btn-open-folder")?.addEventListener("click", triggerFolderPicker);
  document.getElementById("btn-fullscreen")?.addEventListener("click", toggleFullscreen);

  document.addEventListener("fullscreenchange", updateFullscreenButton);
  document.addEventListener("webkitfullscreenchange", updateFullscreenButton);

  fileInput?.addEventListener("change", (e) => {
    if (e.target.files && e.target.files.length > 0) {
      loadPlaylistFiles(e.target.files);
    }
  });

  folderInput?.addEventListener("change", (e) => {
    if (e.target.files && e.target.files.length > 0) {
      loadPlaylistFiles(e.target.files);
    }
  });

  // 드래그 앤 드롭 지원 (단일/다중 파일 모두 지원)
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      loadPlaylistFiles(e.dataTransfer.files);
    }
  });

  // 3분할 터치 영역 (좌 35% / 중 30% / 우 35%)
  document.getElementById("zone-left")?.addEventListener("click", () => {
    if (state.hudVisible) setHudVisible(false);
    if (state.direction === "rtl") {
      goNext();
    } else {
      goPrev();
    }
  });

  document.getElementById("zone-right")?.addEventListener("click", () => {
    if (state.hudVisible) setHudVisible(false);
    if (state.direction === "rtl") {
      goPrev();
    } else {
      goNext();
    }
  });

  document.getElementById("zone-center")?.addEventListener("click", () => {
    setHudVisible(!state.hudVisible);
  });

  // 페이지 슬라이더
  const pageSlider = document.getElementById("page-slider");
  pageSlider?.addEventListener("input", (e) => {
    const val = parseInt(e.target.value, 10);
    const sliderCurrentEl = document.getElementById("slider-current");
    if (sliderCurrentEl && Number.isInteger(val)) {
      sliderCurrentEl.textContent = `${val}p`;
    }
  });
  pageSlider?.addEventListener("change", (e) => {
    const val = parseInt(e.target.value, 10);
    if (Number.isInteger(val)) {
      goToPage(val - 1);
    }
  });

  // 2쪽 자동 / 1쪽 고정 토글
  document.getElementById("btn-toggle-view")?.addEventListener("click", () => {
    state.viewMode = state.viewMode === "double" ? "single" : "double";
    savePrefs();
    goToPage(state.currentPage);
    showToast(state.viewMode === "double" ? "2쪽 자동 보기" : "1쪽 고정 보기 (합본용)");
  });

  // 가로 이미지 자동 단독 표시 토글
  document.getElementById("btn-toggle-autospread")?.addEventListener("click", () => {
    if (state.viewMode !== "double") return;
    state.autoSpread = !state.autoSpread;
    savePrefs();
    goToPage(state.currentPage);
    showToast(state.autoSpread ? "가로 이미지 단독 표시 ON" : "가로 이미지 단독 표시 OFF");
  });

  // 표지 오프셋 토글
  document.getElementById("btn-toggle-cover")?.addEventListener("click", () => {
    if (state.viewMode !== "double") return;
    state.coverOffset = !state.coverOffset;
    savePrefs();
    goToPage(state.currentPage);
    showToast(state.coverOffset ? "표지 단독 표시 ON (1 / 2-3)" : "표지 단독 표시 OFF (1-2 / 3-4)");
  });

  // 넘김 방향 토글
  document.getElementById("btn-toggle-dir")?.addEventListener("click", () => {
    state.direction = state.direction === "rtl" ? "ltr" : "rtl";
    savePrefs();
    if (state.currentSpread.length > 0) {
      const token = ++state.renderToken;
      renderSpread(state.currentSpread, token);
    }
    showToast(state.direction === "rtl" ? "우→좌 넘김 (일본만화)" : "좌→우 넘김 (한국만화)");
  });

  // 키보드 지원 (데스크톱/블루투스 리모컨)
  document.addEventListener("keydown", (e) => {
    if (state.entries.length === 0) return;
    if (e.key === "ArrowLeft") {
      if (state.direction === "rtl") goNext();
      else goPrev();
    } else if (e.key === "ArrowRight") {
      if (state.direction === "rtl") goPrev();
      else goNext();
    } else if (e.key === " " || e.key === "Enter") {
      setHudVisible(!state.hudVisible);
    }
  });

  // 페이지 종료 시 메모리 정리
  window.addEventListener("beforeunload", revokeAllUrls);
}

/* ==================== SERVICE WORKER ==================== */
function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./service-worker.js").catch(() => {});
    });
  }
}

/* ==================== INIT ==================== */
function init() {
  loadPrefs();
  bindEvents();
  updateHudUI([]);
  updateFullscreenButton();
  registerServiceWorker();
}

document.addEventListener("DOMContentLoaded", init);
