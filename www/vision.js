(function () {
  let libsLoaded = false;
  let worker = null;

  function updateStatus(msg, type) {
    const el = document.getElementById('status');
    if (el) {
      el.textContent = msg;
      el.className = type || '';
    }
  }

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
      s.onerror = () => reject(new Error('Ошибка сети при загрузке библиотек'));
      document.head.appendChild(s);
    });
  }

  async function ensureLibs() {
    if (libsLoaded && worker) return;

    updateStatus('1/3: Скачиваю движок зрения (один раз)...');

    const host = 'https://' + 'cdn.jsdelivr.net' + '/npm/';
    const opencvUrl = host + '@techstark/opencv-js@4.9.0-release.3/dist/opencv.js';
    const tesseractUrl = host + 'tesseract.js@5/dist/tesseract.min.js';

    await Promise.all([
      loadScript(opencvUrl),
      loadScript(tesseractUrl)
    ]);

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

    updateStatus('1/3: Запускаю нейросеть...');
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

    rect[0] = pts[sums.indexOf(Math.min(...sums))];
    rect[2] = pts[sums.indexOf(Math.max(...sums))];
    rect[1] = pts[diffs.indexOf(Math.min(...diffs))];
    rect[3] = pts[diffs.indexOf(Math.max(...diffs))];
    return rect;
  }

  function findGridAndWarp(src) {
    const gray = new cv.Mat();
    const blur = new cv.Mat();
    const thresh = new cv.Mat();
    const closed = new cv.Mat();

    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);

    cv.adaptiveThreshold(
      blur,
      thresh,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY_INV,
      21,
      7
    );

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

    const size = 720;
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

    const cleanBoard = new cv.Mat();
    const warpedBlur = new cv.Mat();
    cv.GaussianBlur(warped, warpedBlur, new cv.Size(3, 3), 0);
    cv.adaptiveThreshold(
      warpedBlur,
      cleanBoard,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY_INV,
      35,
      12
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
    // Отступ 9%, чтобы захватывать цифры даже если сетка чуть съехала
    const margin = Math.floor(cellBin.rows * 0.09);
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
        area > cellArea * 0.02 &&
        area < cellArea * 0.85 &&
        rect.height >= h * 0.22 &&
        rect.height <= h * 0.94 &&
        rect.width >= w * 0.07 &&
        rect.width <= w * 0.88;

      const nearCenter =
        cx > w * 0.12 &&
        cx < w * 0.88 &&
        cy > h * 0.12 &&
        cy < h * 0.88;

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

    const canvas = document.createElement('canvas');
    canvas.width = 48;
    canvas.height = 48;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, 48, 48);

    const tempCanvas = document.createElement('canvas');
    cv.imshow(tempCanvas, invertedDigit);

    const scale = Math.min(34 / bestRect.width, 34 / bestRect.height);
    const drawW = bestRect.width * scale;
    const drawH = bestRect.height * scale;
    const offsetX = (48 - drawW) / 2;
    const offsetY = (48 - drawH) / 2;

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

    updateStatus('2/3: Выравниваю сетку...');
    await new Promise((r) => setTimeout(r, 20));

    const prepCanvas = document.createElement('canvas');
    const maxDim = 900;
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

    const tasks = [];
    const cellSize = 80;

    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const cellRect = new cv.Rect(c * cellSize, r * cellSize, cellSize, cellSize);
        const cellMat = cleanBoard.roi(cellRect);
        const digitCanvas = extractCleanDigitCanvas(cellMat);
        cellMat.delete();

        if (digitCanvas) {
          tasks.push({ r, c, canvas: digitCanvas });
        }
      }
    }

    cleanBoard.delete();

    const board = Array.from({ length: 9 }, () => Array(9).fill(0));

    for (let i = 0; i < tasks.length; i++) {
      updateStatus(`3/3: Читаю цифру ${i + 1} из ${tasks.length}...`);
      const { r, c, canvas } = tasks[i];
      const { data } = await worker.recognize(canvas);
      const cleanText = (data.text || '').replace(/[^1-9]/g, '');
      const confidence = data.confidence || 0;

      if (cleanText.length === 1 && confidence >= 20) {
        board[r][c] = parseInt(cleanText, 10);
      }
    }

    return board;
  }

  window.SudokuVision = {
    recognizeSudokuFromImage
  };
})();
