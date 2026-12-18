(function() {
  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function parseMonthToIndex(month) {
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
    const [year, monthNumber] = month.split('-').map(Number);
    return (year * 12) + (monthNumber - 1);
  }

  function pruneOldRecords(state, currentMonth = new Date()) {
    if (!isPlainObject(state?.records)) return 0;
    const month = typeof currentMonth === 'string'
      ? currentMonth
      : `${currentMonth.getFullYear()}-${String(currentMonth.getMonth() + 1).padStart(2, '0')}`;
    const currentIndex = parseMonthToIndex(month);
    if (currentIndex === null) return 0;

    const minimumIndex = currentIndex - 2;
    let removedCount = 0;
    for (const key of Object.keys(state.records)) {
      const recordMonth = key.slice(key.lastIndexOf('_') + 1);
      const recordIndex = parseMonthToIndex(recordMonth);
      if (recordIndex !== null && recordIndex < minimumIndex) {
        delete state.records[key];
        removedCount++;
      }
    }
    return removedCount;
  }

  function isValidAttendanceState(state) {
    if (!isPlainObject(state) ||
        !Array.isArray(state.workers) ||
        !isPlainObject(state.records) ||
        (state.company !== undefined && !isPlainObject(state.company)) ||
        (state.selectedMonth !== undefined && parseMonthToIndex(state.selectedMonth) === null) ||
        (state.selectedWorkerId !== undefined && typeof state.selectedWorkerId !== 'string')) {
      return false;
    }

    const workerIds = new Set();
    for (const worker of state.workers) {
      if (!isPlainObject(worker) || typeof worker.id !== 'string' || !worker.id.trim() ||
          workerIds.has(worker.id)) {
        return false;
      }
      workerIds.add(worker.id);
    }

    return Object.values(state.records).every((record) =>
      isPlainObject(record) &&
      (record.rows === undefined ||
        (Array.isArray(record.rows) && record.rows.every(isPlainObject)))
    );
  }

  globalThis.AttendanceAppState = Object.freeze({
    isValidAttendanceState,
    pruneOldRecords
  });
})();
