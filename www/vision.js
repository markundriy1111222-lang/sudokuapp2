(function () {
  let libsLoaded = false;
  let worker = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector('script[src="' + src + '"]')) {
        resolve();
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Ошибка загрузки скрипта: ' + src));
      document.head.appendChild(s);
    });
  }

  async function ensureLibs() {
    if (libsLoaded && worker) return;

    const opencvUrl = 'https://opencv.org' + '4.x/opencv.js';
    const tesseractUrl = 'https://jsdelivr.net' + 'tesseract.js@5/dist/tesseract.min.js';

    await Promise.all([
      loadScript(opencvUrl),
      loadScript(tesseractUrl)
    ]);

    // Ждем полную готовность WebAssembly внутри OpenCV
    await new Promise((resolve) => {
      if (typeof cv !== 'undefined' && cv.Mat) {
        resolve();
      } else {
        const checkCv = setInterval(() => {
          if (typeof cv !== 'undefined' && cv.Mat) {
            clearInterval(checkCv);
            resolve();
          }
        }, 50);
      }
    });

    worker = await Tesseract.createWorker('eng');
    await worker.setParameters({
      tessedit_char_whitelist: '123456789',
      tessedit_pageseg_mode: '10'
    });

    libsLoaded = true;
  }

  function orderPoints(pts) {
    const rect = [null, null, null, null];
    const sums = pts.map((p) => p.x + p.y);
    const diffs = pts.map((p) => p.y - p.x);

    rect[0] = pts[sums.indexOf(Math.min(...sums))]; // top-left
    rect[2] = pts[sums.indexOf(Math.max(...sums))]; // bottom-right
    rect[1] = pts[diffs.indexOf(Math.min(...diffs))]; // top-right
    rect[3] = pts[diffs.indexOf(Math.max(...diffs))]; // bottom-left
    return rect;
  }

  function findGridAndWarp(src) {
    const gray = new cv.Mat();
    const blur = new cv.Mat();
    const thresh = new cv.Mat();
    const closed = new cv.Mat();

    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);

    // Адаптивное выравнивание освещения под серую газетную бумагу и тени
    cv.adaptiveThreshold(
      blur,
      thresh,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY_INV,
      21,
      7
    );

    // Склеиваем возможные разрывы в линиях рамки
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    cv.morphologyEx(thresh, closed, cv.MORPH_CLOSE, kernel);
    kernel.delete();

    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    cv.findContours(closed, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

    let maxArea = 0;
    let bestQuad = null;
    const imgArea = src.rows * src.cols;

    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      const area = cv.contourArea(cnt);

      // Ищем главный большой квадрат (от 12% площади фото), игнорируя мелкие ответы снизу
      if (area > imgArea * 0.12 && area > maxArea) {
        const peri = cv.arcLength(cnt, true);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.025 * peri, true);
        if (approx.rows === 4) {
          maxArea = area;
          if (bestQuad) bestQuad.delete();
          bestQuad = approx;
        } else {
          approx.delete();
        }
      }
      cnt.delete();
    }

    const size = 900; // 100x100 px на каждую из 81 клетки
    const warped = new cv.Mat();

    if (bestQuad) {
      const pts = [];
      for (let i = 0; i < 4; i++) {
        pts.push({
          x: bestQuad.data32S[i * 2],
          y: bestQuad.data32S[i * 2 + 1]
        });
      }
      bestQuad.delete();

      const [tl, tr, br, bl] = orderPoints(pts);
      const srcCoords = cv.matFromArray(4, 1, cv.CV_32FC2, [
        tl.x, tl.y,
        tr.x, tr.y,
        br.x, br.y,
        bl.x, bl.y
      ]);
      const dstCoords = cv.matFromArray(4, 1, cv.CV_32FC2, [
        0, 0,
        size, 0,
        size, size,
        0, size
      ]);

      const M = cv.getPerspectiveTransform(srcCoords, dstCoords);
      cv.warpPerspective(gray, warped, M, new cv.Size(size, size));

      srcCoords.delete();
      dstCoords.delete();
      M.delete();
    } else {
      cv.resize(gray, warped, new cv.Size(size, size));
    }

    // Финальная бинаризация всей выровненной доски
    const cleanBoard = new cv.Mat();
    const warpedBlur = new cv.Mat();
    cv.GaussianBlur(warped, warpedBlur, new cv.Size(3, 3), 0);
    cv.adaptiveThreshold(
      warpedBlur,
      cleanBoard,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY_INV,
      31,
      15
    );

    gray.delete();
    blur.delete();
    thresh.delete();
    closed.delete();
    contours.delete();
    hierarchy.delete();
    warped.delete();
    warpedBlur.delete();

    return cleanBoard;
  }

  function extractCleanDigitCanvas(cellBin) {
    // Обрезаем 16% с каждого края, чтобы отсечь линии сетки
    const margin = Math.floor(cellBin.rows * 0.16);
    const innerRect = new cv.Rect(
      margin,
      margin,
      cellBin.cols - margin * 2,
      cellBin.rows - margin * 2
    );
    const cropped = cellBin.roi(innerRect);

    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    cv.findContours(cropped, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

    let bestRect = null;
    let maxArea = 0;
    const w = cropped.cols;
    const h = cropped.rows;
    const cellArea = w * h;

    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      const rect = cv.boundingRect(cnt);
      const area = rect.width * rect.height;
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;

      const validSize =
        area > cellArea * 0.035 &&
        area < cellArea * 0.75 &&
        rect.height >= h * 0.30 &&
        rect.height <= h * 0.88 &&
        rect.width >= w * 0.12 &&
        rect.width <= w * 0.80;

      const nearCenter =
        cx > w * 0.22 &&
        cx < w * 0.78 &&
        cy > h * 0.22 &&
        cy < h * 0.78;

      if (validSize && nearCenter && area > maxArea) {
        maxArea = area;
        bestRect = rect;
      }
      cnt.delete();
    }

    if (!bestRect) {
      cropped.delete();
      contours.delete();
      hierarchy.delete();
      return null;
    }

    const digitRoi = cropped.roi(bestRect);
    const invertedDigit = new cv.Mat();
    cv.bitwise_not(digitRoi, invertedDigit);

    // Рисуем черную цифру по центру чистого белого квадрата 64x64
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, 64, 64);

    const tempCanvas = document.createElement('canvas');
    cv.imshow(tempCanvas, invertedDigit);

    const scale = Math.min(42 / bestRect.width, 42 / bestRect.height);
    const drawW = bestRect.width * scale;
    const drawH = bestRect.height * scale;
    const offsetX = (64 - drawW) / 2;
    const offsetY = (64 - drawH) / 2;

    ctx.drawImage(tempCanvas, offsetX, offsetY, drawW, drawH);

    cropped.delete();
    contours.delete();
    hierarchy.delete();
    digitRoi.delete();
    invertedDigit.delete();

    return canvas;
  }

  async function recognizeSudokuFromImage(imgElement) {
    await ensureLibs();

    const prepCanvas = document.createElement('canvas');
    const maxDim = 1200;
    let w = imgElement.naturalWidth || imgElement.width;
    let h = imgElement.naturalHeight || imgElement.height;
    if (w > maxDim || h > maxDim) {
      const ratio = Math.min(maxDim / w, maxDim / h);
      w = Math.round(w * ratio);
      h = Math.round(h * ratio);
    }
    prepCanvas.width = w;
    prepCanvas.height = h;
    prepCanvas.getContext('2d').drawImage(imgElement, 0, 0, w, h);

    const src = cv.imread(prepCanvas);
    const cleanBoard = findGridAndWarp(src);
    src.delete();

    const board = Array.from({ length: 9 }, () => Array(9).fill(0));
    const cellSize = 100;

    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const cellRect = new cv.Rect(c * cellSize, r * cellSize, cellSize, cellSize);
        const cellMat = cleanBoard.roi(cellRect);
        const digitCanvas = extractCleanDigitCanvas(cellMat);
        cellMat.delete();

        if (digitCanvas) {
          const { data } = await worker.recognize(digitCanvas);
          const cleanText = (data.text || '').replace(/[^1-9]/g, '');
          const confidence = data.confidence || 0;

          if (cleanText.length === 1 && confidence >= 50) {
            board[r][c] = parseInt(cleanText, 10);
          }
        }
      }
    }

    cleanBoard.delete();
    return board;
  }

  window.SudokuVision = {
    recognizeSudokuFromImage
  };
})();
