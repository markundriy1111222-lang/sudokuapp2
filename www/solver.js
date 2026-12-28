(function () {
  function isValidPlacement(board, row, col, num) {
    for (let i = 0; i < 9; i++) {
      if (board[row][i] === num) return false;
      if (board[i][col] === num) return false;
    }

    const startRow = Math.floor(row / 3) * 3;
    const startCol = Math.floor(col / 3) * 3;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        if (board[startRow + r][startCol + c] === num) return false;
      }
    }
    return true;
  }

  function isValidBoard(board) {
    if (!Array.isArray(board) || board.length !== 9) return false;
    for (let r = 0; r < 9; r++) {
      if (!Array.isArray(board[r]) || board[r].length !== 9) return false;
      for (let c = 0; c < 9; c++) {
        const val = board[r][c];
        if (val === 0) continue;
        if (!Number.isInteger(val) || val < 1 || val > 9) return false;

        board[r][c] = 0;
        const ok = isValidPlacement(board, r, c, val);
        board[r][c] = val;
        if (!ok) return false;
      }
    }
    return true;
  }

  function findBestEmptyCell(board) {
    let bestCell = null;
    let minOptions = 10;

    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        if (board[r][c] === 0) {
          const options = [];
          for (let num = 1; num <= 9; num++) {
            if (isValidPlacement(board, r, c, num)) {
              options.push(num);
            }
          }
          if (options.length === 0) {
            return { row: r, col: c, options: [] };
          }
          if (options.length < minOptions) {
            minOptions = options.length;
            bestCell = { row: r, col: c, options };
            if (minOptions === 1) return bestCell;
          }
        }
      }
    }
    return bestCell;
  }

  function backtrack(board) {
    const cell = findBestEmptyCell(board);
    if (!cell) return true;
    if (cell.options.length === 0) return false;

    const { row, col, options } = cell;
    for (let i = 0; i < options.length; i++) {
      const num = options[i];
      board[row][col] = num;
      if (backtrack(board)) return true;
      board[row][col] = 0;
    }
    return false;
  }

  function solveSudoku(inputBoard) {
    const board = inputBoard.map(row => row.slice());
    if (!isValidBoard(board)) return null;
    return backtrack(board) ? board : null;
  }

  window.SudokuSolver = {
    solveSudoku,
    isValidBoard
  };
})();
