const PREFS_STORAGE_KEY = "fold_comic_prefs_v1";
const PROGRESS_KEY_PREFIX = "fold_comic_progress_";
const IMAGE_EXT_REGEX = /\.(jpe?g|png|webp)$/i;
const TEXT_EXT_REGEX = /\.txt$/i;
const SUPPORTED_FILE_REGEX = /\.(zip|cbz|txt)$/i;
const PRELOAD_RADIUS = 2;

const TEXT_THEMES = ["dark", "sepia", "light"];
const TEXT_THEME_LABELS = { dark: "다크", sepia: "세피아", light: "라이트" };
const TEXT_FONT_MIN = 14;
const TEXT_FONT_MAX = 28;
const TEXT_FONT_STEP = 2;

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base"
});

const state = {
  readerMode: "comic", // "comic" | "text"
  playlist: [], // Natural Sort된 File 배열 (여러 권 / 폴더 선택)
  currentVolIndex: -1, // 현재 재생목록 인덱스
  isSwitchingVolume: false,
  fileKey: "",
  fileName: "",
  entries: [], // 정렬된 JSZipObject 배열 (이미지만)
  currentPage: 0, // 0-based 현재 기준 페이지
  subPage: 0, // 가로 이미지 분할 보기 시 0(첫 절반) | 1(다음 절반)
  currentSpread: [], // 현재 화면에 표시 중인 페이지 인덱스 배열 (1장 또는 2장)
  viewMode: "double", // "double" (2쪽 자동) | "single" (1쪽 고정)
  splitSpread: false, // true: 가로 이미지(naturalWidth > naturalHeight) 좌/우 절반 분할 표시
  autoSpread: true, // true: 가로 이미지(naturalWidth > naturalHeight) 자동 단독 표시
  coverOffset: true, // true: 1p 단독 후 2-3, 4-5 / false: 1-2, 3-4
  direction: "rtl", // "rtl" (우->좌 일본만화) | "ltr" (좌->우 한국만화)
  // 텍스트 뷰어 전용 상태
  rawTextBytes: null, // Uint8Array (인코딩 즉시 재디코딩용)
  textEncoding: "utf-8", // "utf-8" | "euc-kr"
  textTheme: "dark", // "dark" | "sepia" | "light"
  textFontSize: 18, // 14 ~ 28
  textScrollRatio: 0, // 0 ~ 1
  scrollSaveTimer: null,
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
    if (typeof parsed.splitSpread === "boolean") {
      state.splitSpread = parsed.splitSpread;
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
    if (TEXT_THEMES.includes(parsed.textTheme)) {
      state.textTheme = parsed.textTheme;
    }
    if (
      Number.isInteger(parsed.textFontSize) &&
      parsed.textFontSize >= TEXT_FONT_MIN &&
      parsed.textFontSize <= TEXT_FONT_MAX
    ) {
      state.textFontSize = parsed.textFontSize;
    }
  } catch (_) {}
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        viewMode: state.viewMode,
        splitSpread: state.splitSpread,
        autoSpread: state.autoSpread,
        coverOffset: state.coverOffset,
        direction: state.direction,
        textTheme: state.textTheme,
        textFontSize: state.textFontSize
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
    if (!raw) return { page: 0, subPage: 0 };
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.type === "comic") {
        const page = parseInt(parsed.page, 10);
        const subPage = parsed.subPage === 1 ? 1 : 0;
        if (Number.isInteger(page) && page >= 0 && page < totalPages) {
          return { page, subPage };
        }
      }
      return { page: 0, subPage: 0 };
    }
    const parsed = parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < totalPages) {
      return { page: parsed, subPage: 0 };
    }
  } catch (_) {}
  return { page: 0, subPage: 0 };
}

function loadSavedTextProgress(fileKey) {
  try {
    const raw = localStorage.getItem(fileKey);
    if (!raw) return { ratio: 0, encoding: null };
    const parsed = JSON.parse(raw);
    if (parsed && parsed.type === "text") {
      const ratio =
        typeof parsed.ratio === "number" && parsed.ratio >= 0 && parsed.ratio <= 1
          ? parsed.ratio
          : 0;
      const encoding =
        parsed.encoding === "utf-8" || parsed.encoding === "euc-kr"
          ? parsed.encoding
          : null;
      return { ratio, encoding };
    }
  } catch (_) {}
  return { ratio: 0, encoding: null };
}

function saveProgress() {
  if (!state.fileKey) return;
  try {
    if (state.readerMode === "text") {
      localStorage.setItem(
        state.fileKey,
        JSON.stringify({
          type: "text",
          ratio: Math.round(state.textScrollRatio * 10000) / 10000,
          encoding: state.textEncoding
        })
      );
    } else if (state.entries.length > 0) {
      localStorage.setItem(
        state.fileKey,
        JSON.stringify({
          type: "comic",
          page: state.currentPage,
          subPage: state.subPage
        })
      );
    }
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

  // 분할 보기(splitSpread)가 켜져 있거나 autoSpread가 켜져 있으면 가로 이미지는 단독(1장) 처리
  if (!state.autoSpread && !state.splitSpread) {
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

function isSplitActiveForSpread(spread = state.currentSpread) {
  if (state.readerMode !== "comic" || !state.splitSpread) return false;
  if (spread.length !== 1) return false;
  const dim = state.pageDimensions.get(spread[0]);
  return Boolean(dim && dim.isLandscape);
}

function goNext() {
  if (state.entries.length === 0 || state.isSwitchingVolume) return;
  const spread = state.currentSpread.length > 0
    ? state.currentSpread
    : [state.currentPage];

  // 가로 이미지 분할 보기 중 첫 번째 절반(0)이면 같은 이미지의 두 번째 절반(1)으로 이동
  if (isSplitActiveForSpread(spread) && state.subPage === 0) {
    state.subPage = 1;
    saveProgress();
    const token = ++state.renderToken;
    renderSpread(spread, token);
    return;
  }

  const last = spread[spread.length - 1];
  if (last + 1 < state.entries.length) {
    goToPage(last + 1, { alignBackward: false, subPage: 0 });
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

  // 가로 이미지 분할 보기 중 두 번째 절반(1)이면 같은 이미지의 첫 번째 절반(0)으로 이동
  if (isSplitActiveForSpread(spread) && state.subPage === 1) {
    state.subPage = 0;
    saveProgress();
    const token = ++state.renderToken;
    renderSpread(spread, token);
    return;
  }

  const first = spread[0];
  if (first - 1 >= 0) {
    goToPage(first - 1, { alignBackward: true, subPage: "auto-last" });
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

async function goToPage(pageIndex, { alignBackward = false, subPage = 0 } = {}) {
  if (state.entries.length === 0) return;
  const token = ++state.renderToken;
  const clamped = Math.max(0, Math.min(state.entries.length - 1, pageIndex));

  const spread = await resolveSpreadAt(clamped, { alignBackward });
  if (token !== state.renderToken) return;

  // 분할 보기가 켜져 있고 1장 표시라면 이미지 비율을 확정해 subPage 결정
  let resolvedSubPage = 0;
  if (state.splitSpread && spread.length === 1) {
    const { min, max } = getKeepRange(spread);
    const dim = await ensurePageDimension(spread[0], min, max);
    if (token !== state.renderToken) return;
    if (dim.isLandscape) {
      if (subPage === "auto-last" || subPage === 1) {
        resolvedSubPage = 1;
      }
    }
  }

  state.currentSpread = spread;
  state.currentPage = spread[0];
  state.subPage = resolvedSubPage;
  saveProgress();
  await renderSpread(spread, token);
}

/* ==================== RENDERING ==================== */
function applySplitFrameStyle(spread) {
  const splitFrame = document.getElementById("split-frame");
  if (!splitFrame) return;

  if (!isSplitActiveForSpread(spread)) {
    splitFrame.classList.remove("is-split", "is-half-left", "is-half-right");
    splitFrame.style.removeProperty("--split-aspect");
    return;
  }

  const dim = state.pageDimensions.get(spread[0]);
  const halfAspect = dim && dim.height > 0 ? (dim.width / 2) / dim.height : 0.71;

  // 읽기 방향 연동: RTL(우->좌)은 0=오른쪽, 1=왼쪽 / LTR(좌->우)은 0=왼쪽, 1=오른쪽
  const showRightHalf =
    state.direction === "rtl" ? state.subPage === 0 : state.subPage === 1;

  splitFrame.style.setProperty("--split-aspect", String(halfAspect));
  splitFrame.classList.add("is-split");
  splitFrame.classList.toggle("is-half-right", showRightHalf);
  splitFrame.classList.toggle("is-half-left", !showRightHalf);
}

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
    applySplitFrameStyle(spread);
    imgLeft.src = urls[0] || "";
    imgRight.removeAttribute("src");
  } else {
    spreadContainer.classList.remove("is-single");
    spreadContainer.classList.add("is-double");
    applySplitFrameStyle([]);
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
  const volIndicatorEl = document.getElementById("vol-indicator");
  const fileTitleEl = document.getElementById("file-title");
  const pageIndicatorEl = document.getElementById("page-indicator");

  if (volIndicatorEl) {
    if (state.playlist.length > 0 && state.currentVolIndex >= 0) {
      volIndicatorEl.textContent = `${state.currentVolIndex + 1}/${state.playlist.length}권`;
      volIndicatorEl.hidden = false;
    } else {
      volIndicatorEl.hidden = true;
    }
  }

  if (fileTitleEl) fileTitleEl.textContent = state.fileName || "";

  if (state.readerMode === "text") {
    const pct = Math.round(state.textScrollRatio * 100);
    if (pageIndicatorEl) pageIndicatorEl.textContent = `${pct}%`;

    const textSlider = document.getElementById("text-slider");
    const textSliderCurrent = document.getElementById("text-slider-current");
    const labelTheme = document.getElementById("label-text-theme");
    const labelFontSize = document.getElementById("label-font-size");
    const labelEncoding = document.getElementById("label-text-encoding");
    const btnHudNextVol = document.getElementById("btn-hud-next-vol");
    const labelHudNextVol = document.getElementById("label-hud-next-vol");

    if (textSlider) textSlider.value = String(Math.round(state.textScrollRatio * 1000));
    if (textSliderCurrent) textSliderCurrent.textContent = `${pct}%`;
    if (labelTheme) labelTheme.textContent = TEXT_THEME_LABELS[state.textTheme] || "다크";
    if (labelFontSize) labelFontSize.textContent = `${state.textFontSize}px`;
    if (labelEncoding) labelEncoding.textContent = state.textEncoding.toUpperCase();

    const hasNextVol =
      state.currentVolIndex >= 0 && state.currentVolIndex + 1 < state.playlist.length;
    if (btnHudNextVol && labelHudNextVol) {
      btnHudNextVol.disabled = !hasNextVol;
      btnHudNextVol.classList.toggle("is-active", hasNextVol);
      labelHudNextVol.textContent = hasNextVol ? "다음 권 →" : "마지막 권";
    }
    return;
  }

  const total = state.entries.length;
  const sliderEl = document.getElementById("page-slider");
  const sliderCurrentEl = document.getElementById("slider-current");
  const sliderTotalEl = document.getElementById("slider-total");

  const btnView = document.getElementById("btn-toggle-view");
  const labelView = document.getElementById("label-view");
  const btnSplit = document.getElementById("btn-toggle-split");
  const labelSplit = document.getElementById("label-split");
  const btnAutoSpread = document.getElementById("btn-toggle-autospread");
  const labelAutoSpread = document.getElementById("label-autospread");
  const btnCover = document.getElementById("btn-toggle-cover");
  const labelCover = document.getElementById("label-cover");
  const btnDir = document.getElementById("btn-toggle-dir");
  const labelDir = document.getElementById("label-dir");

  let spreadLabel = "0";
  if (spread.length === 1) {
    spreadLabel = isSplitActiveForSpread(spread)
      ? `${spread[0] + 1} (${state.subPage + 1}/2)`
      : `${spread[0] + 1}`;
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

  if (btnSplit && labelSplit) {
    btnSplit.classList.toggle("is-active", state.splitSpread);
    labelSplit.textContent = state.splitSpread ? "ON" : "OFF";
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

/* ==================== READER MODE SWITCH & TEXT VIEWER ==================== */
function setReaderMode(mode) {
  state.readerMode = mode;
  const isText = mode === "text";

  document.getElementById("spread-container").hidden = isText;
  document.getElementById("touch-layer").hidden = isText;
  document.getElementById("text-stage").hidden = !isText;
  document.getElementById("hud-comic-controls").hidden = isText;
  document.getElementById("hud-text-controls").hidden = !isText;
}

function applyTextAppearance() {
  const stage = document.getElementById("text-stage");
  const body = document.getElementById("text-body");
  if (stage) stage.dataset.theme = state.textTheme;
  if (body) body.style.setProperty("--text-font-size", `${state.textFontSize}px`);
}

function decodeTextBytes(bytes, forcedEncoding = null) {
  if (!bytes || bytes.length === 0) {
    return { text: "", encoding: "utf-8" };
  }

  const hasUtf8Bom =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

  if (forcedEncoding === "euc-kr") {
    try {
      return {
        text: new TextDecoder("euc-kr").decode(bytes),
        encoding: "euc-kr"
      };
    } catch (_) {
      return { text: new TextDecoder("utf-8").decode(bytes), encoding: "utf-8" };
    }
  }

  if (forcedEncoding === "utf-8" || hasUtf8Bom) {
    return {
      text: new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, ""),
      encoding: "utf-8"
    };
  }

  // 자동 감지: UTF-8 fatal 디코딩 시도 후 실패/깨짐 시 EUC-KR 폴백
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!decoded.includes("\uFFFD")) {
      return { text: decoded.replace(/^\uFEFF/, ""), encoding: "utf-8" };
    }
  } catch (_) {
    // Fall through to EUC-KR
  }

  try {
    return {
      text: new TextDecoder("euc-kr").decode(bytes),
      encoding: "euc-kr"
    };
  } catch (_) {
    return { text: new TextDecoder("utf-8").decode(bytes), encoding: "utf-8" };
  }
}

function getTextScrollRatio() {
  const stage = document.getElementById("text-stage");
  if (!stage) return 0;
  const maxScroll = stage.scrollHeight - stage.clientHeight;
  if (maxScroll <= 0) return 0;
  return Math.max(0, Math.min(1, stage.scrollTop / maxScroll));
}

function setTextScrollRatio(ratio) {
  const stage = document.getElementById("text-stage");
  if (!stage) return;
  const clamped = Math.max(0, Math.min(1, ratio));
  const maxScroll = stage.scrollHeight - stage.clientHeight;
  stage.scrollTop = maxScroll > 0 ? Math.round(maxScroll * clamped) : 0;
  state.textScrollRatio = clamped;
}

function updateTextVolumeFooter() {
  const footer = document.getElementById("text-vol-footer");
  const prevBtn = document.getElementById("btn-text-prev-vol");
  const nextBtn = document.getElementById("btn-text-next-vol");
  if (!footer || !prevBtn || !nextBtn) return;

  const hasPrev = state.currentVolIndex > 0;
  const hasNext =
    state.currentVolIndex >= 0 && state.currentVolIndex + 1 < state.playlist.length;

  prevBtn.hidden = !hasPrev;
  nextBtn.hidden = !hasNext;
  footer.hidden = !hasPrev && !hasNext;
}

function openAdjacentVolume(delta) {
  if (state.isSwitchingVolume) return;
  const nextIdx = state.currentVolIndex + delta;
  if (nextIdx < 0 || nextIdx >= state.playlist.length) {
    showToast(delta > 0 ? "마지막 권입니다" : "첫 권입니다");
    return;
  }
  const targetFile = state.playlist[nextIdx];
  const title = formatVolumeTitle(targetFile.name);
  state.currentVolIndex = nextIdx;
  openComicFile(targetFile, {
    startMode: delta > 0 ? "first" : "last",
    customToast: `${delta > 0 ? "다음 권" : "이전 권"}: ${title}`
  });
}

function openTextContent(file, bytes, { startMode = "resume", customToast = "" } = {}) {
  state.fileKey = makeFileKey(file);
  state.fileName = formatVolumeTitle(file.name);
  state.entries = [];
  state.currentSpread = [];
  state.rawTextBytes = bytes;

  const saved = loadSavedTextProgress(state.fileKey);
  const { text, encoding } = decodeTextBytes(bytes, saved.encoding);
  state.textEncoding = encoding;

  setReaderMode("text");
  applyTextAppearance();

  const textBody = document.getElementById("text-body");
  if (textBody) textBody.textContent = text;
  updateTextVolumeFooter();

  let targetRatio = 0;
  let resumed = false;
  if (startMode === "last") {
    targetRatio = 1;
  } else if (startMode === "resume" && saved.ratio > 0) {
    targetRatio = saved.ratio;
    resumed = true;
  }

  setHudVisible(false);

  requestAnimationFrame(() => {
    setTextScrollRatio(targetRatio);
    saveProgress();
    updateHudUI();
  });

  if (customToast) {
    showToast(customToast);
  } else if (resumed) {
    showToast(`이전 위치(${Math.round(targetRatio * 100)}%)부터 이어봅니다`);
  } else {
    showToast(`텍스트 열림 (${encoding.toUpperCase()})`);
  }
}

/* ==================== ZIP / CBZ / TXT PLAYLIST & LOADING ==================== */
function formatVolumeTitle(filename) {
  return String(filename || "").replace(/\.(zip|cbz|txt)$/i, "");
}

function isValidSupportedFile(file) {
  if (!file || !file.name) return false;
  const relPath = file.webkitRelativePath || file.name;
  if (/(^|\/)__MACOSX(\/|$)/i.test(relPath)) return false;
  const segments = relPath.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return false;
  return SUPPORTED_FILE_REGEX.test(file.name);
}

function loadPlaylistFiles(fileList) {
  const files = Array.from(fileList || []).filter(isValidSupportedFile);
  if (files.length === 0) {
    showToast("지원하는 .zip / .cbz / .txt 파일이 없습니다");
    return;
  }

  // 파일명 기준 Natural Sort (1권, 2권, ..., 10권)
  files.sort((a, b) => naturalCollator.compare(a.name, b.name));

  state.playlist = files;
  state.currentVolIndex = 0;

  openComicFile(files[0], { startMode: "resume" });
}

function isValidEntryPath(entry) {
  if (!entry || entry.dir) return false;
  const path = entry.name || "";
  if (/(^|\/)__MACOSX(\/|$)/i.test(path)) return false;
  const segments = path.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return false;
  return true;
}

function isValidImageEntry(entry) {
  return isValidEntryPath(entry) && IMAGE_EXT_REGEX.test(entry.name || "");
}

function isValidTextEntry(entry) {
  return isValidEntryPath(entry) && TEXT_EXT_REGEX.test(entry.name || "");
}

function concatUint8Arrays(chunks) {
  const totalLen = chunks.reduce((sum, arr) => sum + arr.length, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  chunks.forEach((arr) => {
    merged.set(arr, offset);
    offset += arr.length;
  });
  return merged;
}

async function openComicFile(file, { startMode = "resume", customToast = "" } = {}) {
  if (!file) return;

  state.isSwitchingVolume = true;

  const welcomeScreen = document.getElementById("welcome-screen");
  const viewerStage = document.getElementById("viewer-stage");
  if (welcomeScreen) welcomeScreen.hidden = true;
  if (viewerStage) viewerStage.hidden = false;

  setLoading(true, TEXT_EXT_REGEX.test(file.name) ? "텍스트 파일 읽는 중..." : "압축 파일 분석 중...");
  // 직전 권의 모든 ObjectURL 및 텍스트 버퍼 즉시 해제
  revokeAllUrls();
  state.rawTextBytes = null;

  try {
    // 1) .txt 파일 직접 열기
    if (TEXT_EXT_REGEX.test(file.name)) {
      const buffer = await file.arrayBuffer();
      openTextContent(file, new Uint8Array(buffer), { startMode, customToast });
      setLoading(false);
      state.isSwitchingVolume = false;
      return;
    }

    // 2) .zip / .cbz 파일 열기
    if (typeof JSZip === "undefined") {
      setLoading(false);
      state.isSwitchingVolume = false;
      showToast("JSZip 라이브러리를 불러오지 못했습니다");
      return;
    }

    const zip = await JSZip.loadAsync(file);
    const imageEntries = [];
    const textEntries = [];

    zip.forEach((_, zipEntry) => {
      if (isValidImageEntry(zipEntry)) {
        imageEntries.push(zipEntry);
      } else if (isValidTextEntry(zipEntry)) {
        textEntries.push(zipEntry);
      }
    });

    // 이미지 없이 .txt만 들어있는 압축 파일 -> 텍스트 뷰어 자동 전환
    if (imageEntries.length === 0 && textEntries.length > 0) {
      textEntries.sort((a, b) => naturalCollator.compare(a.name, b.name));
      const separator = new TextEncoder().encode("\n\n────────────────────\n\n");
      const byteChunks = [];
      for (let i = 0; i < textEntries.length; i += 1) {
        if (i > 0) byteChunks.push(separator);
        const bytes = await textEntries[i].async("uint8array");
        byteChunks.push(bytes);
      }
      openTextContent(file, concatUint8Arrays(byteChunks), { startMode, customToast });
      setLoading(false);
      state.isSwitchingVolume = false;
      return;
    }

    if (imageEntries.length === 0) {
      setLoading(false);
      state.isSwitchingVolume = false;
      if (state.entries.length === 0 && !state.rawTextBytes) {
        if (welcomeScreen) welcomeScreen.hidden = false;
        if (viewerStage) viewerStage.hidden = true;
      }
      showToast("지원하는 이미지 또는 텍스트(.txt)가 없습니다");
      return;
    }

    // Natural Sort (1.jpg, 2.jpg, ..., 10.jpg)
    imageEntries.sort((a, b) => naturalCollator.compare(a.name, b.name));

    setReaderMode("comic");
    state.fileKey = makeFileKey(file);
    state.fileName = formatVolumeTitle(file.name);
    state.entries = imageEntries;

    let targetPage = 0;
    let targetSubPage = 0;
    let resumed = false;
    let alignBackward = false;
    if (startMode === "last") {
      targetPage = imageEntries.length - 1;
      targetSubPage = "auto-last";
      alignBackward = true;
    } else if (startMode === "resume") {
      const saved = loadSavedProgress(state.fileKey, imageEntries.length);
      targetPage = saved.page;
      targetSubPage = saved.subPage;
      resumed = saved.page > 0 || saved.subPage > 0;
    }

    setHudVisible(false);
    await goToPage(targetPage, { alignBackward, subPage: targetSubPage });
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
    if (state.entries.length === 0 && !state.rawTextBytes) {
      if (welcomeScreen) welcomeScreen.hidden = false;
      if (viewerStage) viewerStage.hidden = true;
    }
    showToast("파일을 열 수 없습니다");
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
    goToPage(state.currentPage, { subPage: state.subPage });
    showToast(state.viewMode === "double" ? "2쪽 자동 보기" : "1쪽 고정 보기 (합본용)");
  });

  // 양면 스캔 절반 분할 보기 (Split Spread) 토글
  document.getElementById("btn-toggle-split")?.addEventListener("click", () => {
    state.splitSpread = !state.splitSpread;
    savePrefs();
    goToPage(state.currentPage, { subPage: 0 });
    showToast(state.splitSpread ? "분할 보기 ON (가로 이미지 좌/우 분할)" : "분할 보기 OFF");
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

  // 텍스트 뷰어 스크롤 진행률 추적 & 저장
  const textStage = document.getElementById("text-stage");
  textStage?.addEventListener(
    "scroll",
    () => {
      if (state.readerMode !== "text") return;
      state.textScrollRatio = getTextScrollRatio();
      updateHudUI();
      if (state.scrollSaveTimer) clearTimeout(state.scrollSaveTimer);
      state.scrollSaveTimer = setTimeout(saveProgress, 250);
    },
    { passive: true }
  );

  // 텍스트 뷰어 중앙 터치로 HUD 토글 (스크롤과 구분)
  let tapStartX = 0;
  let tapStartY = 0;
  let tapStartTime = 0;

  textStage?.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, a, input")) return;
    tapStartX = e.clientX;
    tapStartY = e.clientY;
    tapStartTime = Date.now();
  });

  textStage?.addEventListener("pointerup", (e) => {
    if (state.readerMode !== "text") return;
    if (e.target.closest("button, a, input")) return;
    const dx = Math.abs(e.clientX - tapStartX);
    const dy = Math.abs(e.clientY - tapStartY);
    const elapsed = Date.now() - tapStartTime;
    const selection = window.getSelection?.();
    const hasSelection = selection && selection.toString().length > 0;

    if (!hasSelection && dx < 10 && dy < 10 && elapsed < 350) {
      const vw = window.innerWidth || 1;
      const relX = e.clientX / vw;
      if (relX >= 0.2 && relX <= 0.8) {
        setHudVisible(!state.hudVisible);
      }
    }
  });

  // 텍스트 스크롤 슬라이더
  const textSlider = document.getElementById("text-slider");
  textSlider?.addEventListener("input", (e) => {
    const val = parseInt(e.target.value, 10);
    if (Number.isInteger(val)) {
      setTextScrollRatio(val / 1000);
      updateHudUI();
    }
  });
  textSlider?.addEventListener("change", saveProgress);

  // 텍스트 테마 3단 전환 (다크 -> 세피아 -> 라이트)
  document.getElementById("btn-text-theme")?.addEventListener("click", () => {
    const idx = TEXT_THEMES.indexOf(state.textTheme);
    state.textTheme = TEXT_THEMES[(idx + 1) % TEXT_THEMES.length];
    applyTextAppearance();
    savePrefs();
    updateHudUI();
    showToast(`테마: ${TEXT_THEME_LABELS[state.textTheme]}`);
  });

  // 텍스트 글자 크기 조절 (14px ~ 28px)
  const adjustFontSize = (delta) => {
    const next = Math.max(
      TEXT_FONT_MIN,
      Math.min(TEXT_FONT_MAX, state.textFontSize + delta)
    );
    if (next === state.textFontSize) return;
    const prevRatio = getTextScrollRatio();
    state.textFontSize = next;
    applyTextAppearance();
    savePrefs();
    requestAnimationFrame(() => {
      setTextScrollRatio(prevRatio);
      updateHudUI();
    });
  };
  document.getElementById("btn-font-dec")?.addEventListener("click", () => adjustFontSize(-TEXT_FONT_STEP));
  document.getElementById("btn-font-inc")?.addEventListener("click", () => adjustFontSize(TEXT_FONT_STEP));

  // 텍스트 인코딩 수동 전환 (UTF-8 <-> EUC-KR)
  document.getElementById("btn-text-encoding")?.addEventListener("click", () => {
    if (!state.rawTextBytes) return;
    const prevRatio = getTextScrollRatio();
    const nextEnc = state.textEncoding === "utf-8" ? "euc-kr" : "utf-8";
    const { text, encoding } = decodeTextBytes(state.rawTextBytes, nextEnc);
    state.textEncoding = encoding;
    const textBody = document.getElementById("text-body");
    if (textBody) textBody.textContent = text;
    saveProgress();
    requestAnimationFrame(() => {
      setTextScrollRatio(prevRatio);
      updateHudUI();
    });
    showToast(`인코딩 전환: ${encoding.toUpperCase()}`);
  });

  // 텍스트 권 이동 버튼 (최하단 & HUD)
  document.getElementById("btn-text-prev-vol")?.addEventListener("click", () => openAdjacentVolume(-1));
  document.getElementById("btn-text-next-vol")?.addEventListener("click", () => openAdjacentVolume(1));
  document.getElementById("btn-hud-next-vol")?.addEventListener("click", () => openAdjacentVolume(1));

  // 키보드 지원 (데스크톱/블루투스 리모컨)
  document.addEventListener("keydown", (e) => {
    if (state.readerMode === "text") return;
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

  // 페이지 이탈 시 진행률 저장 및 메모리 정리
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveProgress();
  });
  window.addEventListener("beforeunload", () => {
    saveProgress();
    revokeAllUrls();
  });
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
