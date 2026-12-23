/**
 * Shared Backend Task Calculation & Matching Utilities
 * Mirrors frontend src/utils/taskCalculations.js so all BI Analytics,
 * BI AI Chat tools, and Overview pages produce identical counts.
 */

export const normalizeText = (value) =>
  String(value ?? "")
    .toLowerCase()
    .trim();

export const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const parseTaskDate = (dateInput) => {
  if (!dateInput) return null;
  if (dateInput instanceof Date) {
    if (isNaN(dateInput.getTime())) return null;
    return new Date(dateInput.getFullYear(), dateInput.getMonth(), dateInput.getDate());
  }
  if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    const parts = dateInput.trim().split("-");
    return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
  }
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
};

export const isSameDay = (d1, d2) => {
  const p1 = parseTaskDate(d1);
  const p2 = parseTaskDate(d2);
  if (!p1 || !p2) return false;
  return (
    p1.getFullYear() === p2.getFullYear() &&
    p1.getMonth() === p2.getMonth() &&
    p1.getDate() === p2.getDate()
  );
};

export const isBeforeDay = (d1, d2) => {
  const p1 = parseTaskDate(d1);
  const p2 = parseTaskDate(d2);
  if (!p1 || !p2) return false;
  return p1.getTime() < p2.getTime();
};

export const isAfterDay = (d1, d2) => {
  const p1 = parseTaskDate(d1);
  const p2 = parseTaskDate(d2);
  if (!p1 || !p2) return false;
  return p1.getTime() > p2.getTime();
};

export const isTaskCompleted = (task, userId = null) => {
  if (!task) return false;
  if (userId && Array.isArray(task.subTasks)) {
    const targetId = normalizeText(userId);
    const mySub = task.subTasks.find(
      (st) => normalizeText(st.assignedToInternId) === targetId,
    );
    if (mySub) {
      return (
        mySub.status === "completed" ||
        (mySub.targetQuantity > 0 &&
          (mySub.completedQuantity || 0) >= mySub.targetQuantity)
      );
    }
  }
  if (task.status === "completed") return true;
  if (task.targetQuantity > 0 && (task.completedQuantity || 0) >= task.targetQuantity) {
    return true;
  }
  return false;
};

export const isTaskMissed = (task, refDate = new Date(), userId = null) => {
  if (!task || isTaskCompleted(task, userId)) return false;
  if (!task.dailyExpiry) return false;
  const rawDue = task.dueDate || task.date;
  if (!rawDue) return false;
  if (isSameDay(rawDue, refDate)) return false;
  return isBeforeDay(rawDue, refDate);
};

export const isTaskUpcoming = (task, refDate = new Date(), userId = null) => {
  if (!task || isTaskCompleted(task, userId)) return false;
  if (isTaskMissed(task, refDate, userId)) return false;

  const rawStart = task.startDate ? parseTaskDate(task.startDate) : null;
  const rawDue = task.dueDate
    ? parseTaskDate(task.dueDate)
    : task.date
      ? parseTaskDate(task.date)
      : null;

  if (task.frequency === "Weekly" || task.frequency === "Monthly") {
    const start = rawStart || rawDue;
    if (!start) return false;
    return isAfterDay(start, refDate);
  }
  if (!rawDue) return false;
  return isAfterDay(rawDue, refDate);
};

export const isTaskToday = (task, refDate = new Date(), userId = null) => {
  if (!task || isTaskCompleted(task, userId)) return false;
  if (isTaskMissed(task, refDate, userId)) return false;
  if (isTaskUpcoming(task, refDate, userId)) return false;
  return true;
};

export const summarizeTasksExact = (tasks = [], refDate = new Date(), userId = null) => {
  let completed = 0;
  let missed = 0;
  let today = 0;
  let upcoming = 0;
  let inprogress = 0;

  tasks.forEach((task) => {
    if (isTaskCompleted(task, userId)) {
      completed++;
    } else if (isTaskMissed(task, refDate, userId)) {
      missed++;
    } else if (isTaskUpcoming(task, refDate, userId)) {
      upcoming++;
    } else {
      today++;
      if (task.status === "inprogress") inprogress++;
    }
  });

  const total = tasks.length;
  const pending = today + upcoming;
  const completionRate = total > 0 ? Math.round((completed / total) * 100) : 0;

  return {
    total,
    completed,
    today,
    upcoming,
    missed,
    overdue: missed,
    inprogress,
    pending,
    completionRate,
  };
};

export const buildCompanyMatchValues = (comp) => {
  if (!comp) return [];
  const vals = new Set();
  if (comp.id) vals.add(comp.id);
  if (comp._id) vals.add(comp._id.toString());
  if (comp.name) vals.add(comp.name);
  return Array.from(vals).map((v) => new RegExp(`^${escapeRegex(v)}$`, "i"));
};
