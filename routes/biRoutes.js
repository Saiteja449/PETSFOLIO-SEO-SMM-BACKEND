import express from "express";
import axios from "axios";
import User from "../models/User.js";
import Company from "../models/Company.js";
import Task from "../models/Task.js";
import TaskTemplate from "../models/TaskTemplate.js";
import Notification from "../models/Notification.js";
import EmployeeTarget from "../models/EmployeeTarget.js";
import Lead from "../models/Lead.js";
import TrackedLink from "../models/TrackedLink.js";
import LinkClick from "../models/LinkClick.js";
import BrandAdConfig from "../models/BrandAdConfig.js";
import Holiday from "../models/Holiday.js";
import InstagramAccount from "../models/InstagramAccount.js";
import InstagramPost from "../models/InstagramPost.js";
import InstagramInsight from "../models/InstagramInsight.js";
import YoutubeAccount from "../models/YoutubeAccount.js";
import YoutubeInsight from "../models/YoutubeInsight.js";
import GaProperty from "../models/GaProperty.js";
import GoogleAccount from "../models/GoogleAccount.js";
import TrackedVideo from "../models/TrackedVideo.js";
import BIChatSession from "../models/BIChatSession.js";
import { protect } from "../middleware/authMiddleware.js";
import {
  sendMonthlyPerformanceReports,
  compileUserMonthlyPerformance,
  generateMonthlyReportHTML,
  getPreviousMonthDateRange,
} from "../services/monthlyReportService.js";
import {
  getBiOverview,
  getBiProductivity,
  getBiSuggestions,
  getBiMarketing,
} from "../controllers/biAnalyticsController.js";
import {
  buildCompanyMatchValues,
  escapeRegex,
  isTaskCompleted,
  isTaskMissed,
  isTaskToday,
  isTaskUpcoming,
  normalizeText,
  parseTaskDate,
  summarizeTasksExact,
} from "../utils/biTaskUtils.js";

const router = express.Router();

// Apply authentication to all BI routes
router.use(protect);

// --- Core BI Dashboard & Productivity Analytics ---
router.get("/overview", getBiOverview);
router.get("/productivity", getBiProductivity);
router.get("/suggestions", getBiSuggestions);
router.get("/marketing", getBiMarketing);

// 1. Get all chat sessions for the logged in user
router.get("/sessions", async (req, res) => {
  try {
    const sessions = await BIChatSession.find({ userId: req.user._id })
      .select("title createdAt updatedAt")
      .sort({ updatedAt: -1 });
    res.json(sessions);
  } catch (error) {
    console.error("Error fetching sessions:", error);
    res.status(500).json({ error: "Failed to fetch chat sessions" });
  }
});

// 2. Get a specific chat session with its messages
router.get("/sessions/:id", async (req, res) => {
  try {
    const session = await BIChatSession.findOne({
      _id: req.params.id,
      userId: req.user._id,
    });
    if (!session) {
      return res.status(404).json({ error: "Chat session not found" });
    }
    res.json(session);
  } catch (error) {
    console.error("Error fetching session:", error);
    res.status(500).json({ error: "Failed to fetch chat session" });
  }
});

// 3. Delete a chat session
router.delete("/sessions/:id", async (req, res) => {
  try {
    const session = await BIChatSession.findOneAndDelete({
      _id: req.params.id,
      userId: req.user._id,
    });
    if (!session) {
      return res.status(404).json({ error: "Chat session not found" });
    }
    res.json({ message: "Chat session deleted successfully" });
  } catch (error) {
    console.error("Error deleting session:", error);
    res.status(500).json({ error: "Failed to delete chat session" });
  }
});

// Helper: Resolve brand by name or slug
async function resolveCompany(companyName) {
  if (!companyName || companyName === "all") return null;
  const rx = new RegExp(escapeRegex(companyName), "i");
  return Company.findOne({ $or: [{ name: rx }, { id: rx }] }).lean();
}

// Helper: Resolve user by name or email
async function resolveUser(employeeName) {
  if (!employeeName) return null;
  const rx = new RegExp(escapeRegex(employeeName), "i");
  return User.findOne({ $or: [{ name: rx }, { email: rx }] }).lean();
}

// --- Accurate Whitelist Filter Builder ---
async function buildFilter(collection, params = {}) {
  const filter = {};
  const {
    role,
    department,
    taskType,
    employeeName,
    companyName,
    status,
    isBlocked,
    startDate,
    endDate,
  } = params;

  if (collection === "users") {
    if (role && role !== "all") {
      filter.role = role.toLowerCase();
    }
    if (department && department !== "all") {
      filter.department = { $in: [new RegExp(`^${escapeRegex(department)}$`, "i")] };
    }
    if (typeof isBlocked === "boolean") {
      filter.isBlocked = isBlocked;
    }
    if (employeeName) {
      filter.name = { $regex: new RegExp(escapeRegex(employeeName), "i") };
    }
  } else if (collection === "companies") {
    filter.active = { $ne: false };
    if (companyName) {
      const rx = new RegExp(escapeRegex(companyName), "i");
      filter.$or = [{ name: rx }, { id: rx }];
    }
  } else if (collection === "tasks") {
    filter.isArchived = { $ne: true };
    const dept = (department || taskType || "all").toLowerCase();
    if (dept !== "all") {
      filter.department = new RegExp(`^${escapeRegex(dept)}$`, "i");
    }
    // Only apply literal DB status if it's a real Mongo enum; virtual statuses are filtered in JS
    const rawStatus = normalizeText(status);
    if (rawStatus === "completed" || rawStatus === "inprogress" || rawStatus === "notstarted") {
      filter.status = rawStatus;
    }
    if (employeeName) {
      const user = await resolveUser(employeeName);
      if (user) {
        const uid = user._id.toString();
        filter.$or = [
          { employeeId: uid },
          { employeeId: user._id },
          { assignedTo: new RegExp(`^${escapeRegex(user.email)}$`, "i") },
          { "subTasks.assignedToInternId": uid },
        ];
      } else {
        filter._id = null; // explicitly return 0 if person not found
      }
    }
    if (companyName) {
      const comp = await resolveCompany(companyName);
      if (comp) {
        filter.companyId = { $in: buildCompanyMatchValues(comp) };
      } else {
        filter.companyId = new RegExp(`^${escapeRegex(companyName)}$`, "i");
      }
    }
    if (startDate || endDate) {
      const start = startDate ? parseTaskDate(startDate) : null;
      const end = endDate ? parseTaskDate(endDate) : null;
      if (start) start.setHours(0, 0, 0, 0);
      if (end) end.setHours(23, 59, 59, 999);
      const dueCond = {};
      if (start) dueCond.$gte = start;
      if (end) dueCond.$lte = end;
      filter.dueDate = dueCond;
    }
  } else if (collection === "targets") {
    if (employeeName) {
      const user = await resolveUser(employeeName);
      if (user) filter.employeeId = user._id;
      else filter._id = null;
    }
    if (companyName) {
      const comp = await resolveCompany(companyName);
      if (comp) {
        filter.companyId = { $in: buildCompanyMatchValues(comp) };
      } else {
        filter.companyId = new RegExp(`^${escapeRegex(companyName)}$`, "i");
      }
    }
    if (department && department !== "all") {
      filter.targetType = new RegExp(`^${escapeRegex(department)}$`, "i");
    }
  } else if (collection === "leads") {
    if (companyName) {
      const comp = await resolveCompany(companyName);
      if (comp) filter.companyId = { $in: buildCompanyMatchValues(comp) };
    }
    if (status && status !== "all") {
      filter.status = new RegExp(`^${escapeRegex(status)}$`, "i");
    }
  }

  return filter;
}

function applyVirtualStatusFilter(tasks, status, userId = null) {
  const s = normalizeText(status);
  if (!s || s === "all") return tasks;
  if (s === "completed") return tasks.filter((t) => isTaskCompleted(t, userId));
  if (s === "missed" || s === "overdue") return tasks.filter((t) => isTaskMissed(t, new Date(), userId));
  if (s === "today") return tasks.filter((t) => isTaskToday(t, new Date(), userId));
  if (s === "upcoming") return tasks.filter((t) => isTaskUpcoming(t, new Date(), userId));
  if (s === "pending")
    return tasks.filter(
      (t) => isTaskToday(t, new Date(), userId) || isTaskUpcoming(t, new Date(), userId),
    );
  if (s === "inprogress")
    return tasks.filter(
      (t) => t.status === "inprogress" && !isTaskCompleted(t, userId) && !isTaskMissed(t, new Date(), userId),
    );
  return tasks;
}

// Tool 1: Exact Headcount and Breakdown by Role/Status/Department
async function executeGetUserSummary(params = {}) {
  try {
    const match = {};
    if (params.role && params.role !== "all") {
      match.role = params.role.toLowerCase();
    }
    if (params.department && params.department !== "all") {
      match.department = { $in: [new RegExp(`^${escapeRegex(params.department)}$`, "i")] };
    }

    const roleStats = await User.aggregate([
      { $match: match },
      {
        $group: {
          _id: { role: "$role", isBlocked: { $ifNull: ["$isBlocked", false] } },
          count: { $sum: 1 },
        },
      },
    ]);

    const deptStats = await User.aggregate([
      { $match: match },
      { $unwind: "$department" },
      { $group: { _id: "$department", count: { $sum: 1 } } },
    ]);

    let totalUsers = 0;
    let activeUsers = 0;
    let blockedUsers = 0;
    const byRole = {
      employee: { total: 0, active: 0, blocked: 0 },
      intern: { total: 0, active: 0, blocked: 0 },
      manager: { total: 0, active: 0, blocked: 0 },
    };

    roleStats.forEach((item) => {
      const role = item._id.role || "employee";
      const isBlocked = Boolean(item._id.isBlocked);
      const count = item.count;
      totalUsers += count;
      if (isBlocked) blockedUsers += count;
      else activeUsers += count;
      if (!byRole[role]) byRole[role] = { total: 0, active: 0, blocked: 0 };
      byRole[role].total += count;
      if (isBlocked) byRole[role].blocked += count;
      else byRole[role].active += count;
    });

    const byDepartment = {};
    deptStats.forEach((item) => {
      if (item._id) byDepartment[item._id] = item.count;
    });

    return {
      totalUsers,
      activeUsers,
      blockedUsers,
      breakdownByRole: byRole,
      byDepartment,
    };
  } catch (err) {
    console.error("Error in executeGetUserSummary:", err);
    return { error: err.message };
  }
}

// Tool 2: Exact Task Summary (mutually exclusive buckets matching all 4 Overview pages!)
async function executeGetTaskSummary(params = {}) {
  try {
    const now = new Date();
    const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const defaultEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const period = params.period || "this-month";

    let start = params.startDate ? parseTaskDate(params.startDate) : defaultStart;
    let end = params.endDate ? parseTaskDate(params.endDate) : defaultEnd;

    if (period === "all-time" && !params.startDate && !params.endDate) {
      start = null;
      end = null;
    } else if (period === "last-month") {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      end = new Date(now.getFullYear(), now.getMonth(), 0);
    } else if (period === "today") {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    }

    const filter = { isArchived: { $ne: true } };
    if (start && end) {
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      filter.dueDate = { $gte: start, $lte: end };
    }
    if (params.department && params.department !== "all") {
      filter.department = new RegExp(`^${escapeRegex(params.department)}$`, "i");
    }

    let matchedCompany = null;
    if (params.companyName && params.companyName !== "all") {
      matchedCompany = await resolveCompany(params.companyName);
      if (matchedCompany) {
        filter.companyId = { $in: buildCompanyMatchValues(matchedCompany) };
      } else {
        return { error: `Brand '${params.companyName}' not found.` };
      }
    }

    let matchedUser = null;
    if (params.employeeName) {
      matchedUser = await resolveUser(params.employeeName);
      if (!matchedUser) {
        return { error: `User '${params.employeeName}' not found.` };
      }
      const uid = matchedUser._id.toString();
      filter.$or = [
        { employeeId: uid },
        { employeeId: matchedUser._id },
        { assignedTo: new RegExp(`^${escapeRegex(matchedUser.email)}$`, "i") },
        { "subTasks.assignedToInternId": uid },
      ];
    }

    const tasks = await Task.find(filter).lean();
    const userId = matchedUser?.role === "intern" ? matchedUser._id.toString() : null;
    const summary = summarizeTasksExact(tasks, now, userId);

    const departments = ["SMM", "SEO", "Content", "Sales", "Creative"];
    const byDepartment = {};
    departments.forEach((dept) => {
      const dTasks = tasks.filter((t) => normalizeText(t.department) === normalizeText(dept));
      if (dTasks.length > 0) {
        byDepartment[dept] = summarizeTasksExact(dTasks, now, userId);
      }
    });

    return {
      scope: {
        brand: matchedCompany ? matchedCompany.name : "All Brands",
        person: matchedUser ? `${matchedUser.name} (${matchedUser.role})` : "All Staff",
        department: params.department || "All Departments",
        dateRange:
          start && end
            ? `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`
            : "All Time",
      },
      summary,
      byDepartment,
      note: "Exact mutually exclusive counts: total = completed + missed + today + upcoming",
    };
  } catch (err) {
    console.error("Error in executeGetTaskSummary:", err);
    return { error: err.message };
  }
}

// Tool 3: Brand Summary (tasks, contributors, leads, clicks, Meta/Google Ads status)
async function executeGetBrandSummary(params = {}) {
  try {
    const now = new Date();
    const start = params.startDate
      ? parseTaskDate(params.startDate)
      : new Date(now.getFullYear(), now.getMonth(), 1);
    const end = params.endDate
      ? parseTaskDate(params.endDate)
      : new Date(now.getFullYear(), now.getMonth() + 1, 0);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const compQuery = { active: { $ne: false } };
    if (params.companyName && params.companyName !== "all") {
      const rx = new RegExp(escapeRegex(params.companyName), "i");
      compQuery.$or = [{ name: rx }, { id: rx }];
    }
    const companies = await Company.find(compQuery).lean();
    if (companies.length === 0) {
      return { error: `No active brand found matching '${params.companyName}'.` };
    }

    const [allTasks, allUsers, allLeads, allLinks, adConfigs] = await Promise.all([
      Task.find({ isArchived: { $ne: true }, dueDate: { $gte: start, $lte: end } }).lean(),
      User.find({}).select("name role assignedCompanies isBlocked").lean(),
      Lead.find({ createdAt: { $gte: start, $lte: end } }).lean(),
      TrackedLink.find({ isActive: true }).lean(),
      BrandAdConfig.find({}).lean(),
    ]);

    const linkIds = allLinks.map((l) => l._id);
    const allClicks = await LinkClick.find({
      linkId: { $in: linkIds },
      createdAt: { $gte: start, $lte: end },
    })
      .select("linkId")
      .lean();

    const brands = companies.map((comp) => {
      const keys = new Set(
        [comp.id, comp._id?.toString(), comp.name].filter(Boolean).map(normalizeText),
      );
      const bTasks = allTasks.filter((t) => keys.has(normalizeText(t.companyId)));
      const bStats = summarizeTasksExact(bTasks, now);
      const bLeads = allLeads.filter((l) => keys.has(normalizeText(l.companyId)));
      const bLinkIdSet = new Set(
        allLinks.filter((l) => keys.has(normalizeText(l.companyId))).map((l) => l._id.toString()),
      );
      const bClicks = allClicks.filter((c) => bLinkIdSet.has(c.linkId?.toString())).length;
      const bStaff = allUsers.filter((u) =>
        (u.assignedCompanies || []).some((ac) => keys.has(normalizeText(ac))),
      );
      const adCfg = adConfigs.find((a) => normalizeText(a.companyId) === normalizeText(comp.id));

      return {
        brand: comp.name,
        industry: comp.industry || "",
        assignedStaff: bStaff.length,
        tasks: bStats,
        leads: {
          total: bLeads.length,
          converted: bLeads.filter((l) => l.status === "converted").length,
        },
        trackedLinkClicks: bClicks,
        integrations: {
          metaAdsConfigured: Boolean(adCfg?.metaAds?.enabled && adCfg?.metaAds?.adAccountId),
          metaAdsSpend: adCfg?.metaAdsSnapshot?.spend || 0,
          googleAdsConfigured: Boolean(
            adCfg?.googleAds?.enabled && adCfg?.googleAds?.customerId,
          ),
          googleAdsSpend: adCfg?.googleAdsSnapshot?.spend || 0,
        },
      };
    });

    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      totalBrands: brands.length,
      brands,
    };
  } catch (err) {
    console.error("Error in executeGetBrandSummary:", err);
    return { error: err.message };
  }
}

// Tool 4: Count Documents in Any Collection
async function executeCountDocuments(params) {
  try {
    const { collection, status } = params;
    const filter = await buildFilter(collection, params);

    let count = 0;
    if (collection === "users") {
      count = await User.countDocuments(filter);
    } else if (collection === "companies") {
      count = await Company.countDocuments(filter);
    } else if (collection === "targets") {
      count = await EmployeeTarget.countDocuments(filter);
    } else if (collection === "leads") {
      count = await Lead.countDocuments(filter);
    } else if (collection === "tasks") {
      const rawStatus = normalizeText(status);
      if (["missed", "overdue", "today", "upcoming", "pending"].includes(rawStatus)) {
        const docs = await Task.find(filter).lean();
        count = applyVirtualStatusFilter(docs, rawStatus).length;
      } else {
        count = await Task.countDocuments(filter);
      }
    } else {
      return { error: `Unknown collection: ${collection}` };
    }

    return { collection, filterApplied: params, count };
  } catch (err) {
    console.error("Error in executeCountDocuments:", err);
    return { error: err.message };
  }
}

// Tool 5: Query Database with Pagination Metadata
async function executeQueryDatabase(params) {
  try {
    const { collection, limit = 20, status } = params;
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const filter = await buildFilter(collection, params);

    let totalMatching = 0;
    let data = [];

    if (collection === "users") {
      totalMatching = await User.countDocuments(filter);
      data = await User.find(filter)
        .select("-password -currentToken")
        .limit(safeLimit)
        .lean();
    } else if (collection === "companies") {
      totalMatching = await Company.countDocuments(filter);
      data = await Company.find(filter).limit(safeLimit).lean();
    } else if (collection === "targets") {
      totalMatching = await EmployeeTarget.countDocuments(filter);
      data = await EmployeeTarget.find(filter)
        .populate("employeeId", "name role")
        .populate("templateId", "name department")
        .limit(safeLimit)
        .lean();
    } else if (collection === "leads") {
      totalMatching = await Lead.countDocuments(filter);
      data = await Lead.find(filter).sort({ createdAt: -1 }).limit(safeLimit).lean();
    } else if (collection === "tasks") {
      const rawStatus = normalizeText(status);
      if (["missed", "overdue", "today", "upcoming", "pending"].includes(rawStatus)) {
        const docs = await Task.find(filter).select("-description -url").sort({ dueDate: -1 }).lean();
        const filtered = applyVirtualStatusFilter(docs, rawStatus);
        totalMatching = filtered.length;
        data = filtered.slice(0, safeLimit);
      } else {
        totalMatching = await Task.countDocuments(filter);
        data = await Task.find(filter)
          .select("-description -url")
          .sort({ dueDate: -1 })
          .limit(safeLimit)
          .lean();
      }
    } else {
      return { error: `Unknown collection: ${collection}` };
    }

    return {
      totalMatching,
      returned: data.length,
      hasMore: totalMatching > data.length,
      data,
    };
  } catch (err) {
    console.error("Error executing query:", err);
    return { error: err.message };
  }
}

// Tool 6: Ranked Staff Performance (employees or interns in a single accurate call)
async function executeGetStaffPerformance(params = {}) {
  try {
    const now = new Date();
    const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const defaultEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const period = params.period || "this-month";

    let start = params.startDate ? parseTaskDate(params.startDate) : defaultStart;
    let end = params.endDate ? parseTaskDate(params.endDate) : defaultEnd;

    if (period === "all-time" && !params.startDate && !params.endDate) {
      start = null;
      end = null;
    } else if (period === "last-month") {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      end = new Date(now.getFullYear(), now.getMonth(), 0);
    }

    const userFilter = { isBlocked: { $ne: true } };
    if (params.role && params.role !== "all") {
      userFilter.role = params.role.toLowerCase();
    } else {
      userFilter.role = { $in: ["employee", "intern"] };
    }
    if (params.department && params.department !== "all") {
      userFilter.department = { $in: [new RegExp(`^${escapeRegex(params.department)}$`, "i")] };
    }

    const users = await User.find(userFilter)
      .select("name email role department")
      .lean();

    const taskFilter = { isArchived: { $ne: true } };
    if (start && end) {
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      taskFilter.dueDate = { $gte: start, $lte: end };
    }
    if (params.department && params.department !== "all") {
      taskFilter.department = new RegExp(`^${escapeRegex(params.department)}$`, "i");
    }

    const tasks = await Task.find(taskFilter).lean();

    const rankings = users
      .map((u) => {
        const uid = String(u._id);
        const uEmail = normalizeText(u.email);
        const uTasks = tasks.filter((t) => {
          if (String(t.employeeId) === uid) return true;
          if (uEmail && normalizeText(t.assignedTo) === uEmail) return true;
          if (Array.isArray(t.subTasks)) {
            return t.subTasks.some((st) => String(st.assignedToInternId) === uid);
          }
          return false;
        });
        const stats = summarizeTasksExact(
          uTasks,
          now,
          u.role === "intern" ? uid : null,
        );
        return {
          name: u.name,
          role: u.role,
          departments: u.department || [],
          ...stats,
        };
      })
      .sort((a, b) => {
        if (b.completionRate !== a.completionRate) return b.completionRate - a.completionRate;
        if (b.completed !== a.completed) return b.completed - a.completed;
        return b.total - a.total;
      });

    return {
      dateRange:
        start && end
          ? `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`
          : "All Time",
      totalStaff: rankings.length,
      rankings,
    };
  } catch (err) {
    console.error("Error in executeGetStaffPerformance:", err);
    return { error: err.message };
  }
}

// Tool 7: Social Media Engagement (Instagram posts/likes/comments + YouTube + GA4 status)
async function executeGetSocialEngagement(params = {}) {
  try {
    const now = new Date();
    const start = params.startDate
      ? parseTaskDate(params.startDate)
      : new Date(now.getFullYear(), now.getMonth(), 1);
    const end = params.endDate
      ? parseTaskDate(params.endDate)
      : new Date(now.getFullYear(), now.getMonth() + 1, 0);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const compQuery = { active: { $ne: false } };
    if (params.companyName && params.companyName !== "all") {
      const rx = new RegExp(escapeRegex(params.companyName), "i");
      compQuery.$or = [{ name: rx }, { id: rx }];
    }
    const companies = await Company.find(compQuery).lean();
    if (companies.length === 0) {
      return { error: `No active brand found matching '${params.companyName}'.` };
    }

    const [igAccounts, ytAccounts, gaProperties] = await Promise.all([
      InstagramAccount.find({}).lean(),
      YoutubeAccount.find({}).lean(),
      GaProperty.find({}).lean(),
    ]);

    const igIds = igAccounts.map((a) => a._id);
    const ytIds = ytAccounts.map((a) => a._id);

    const [igPosts, igInsights, ytInsights] = await Promise.all([
      igIds.length
        ? InstagramPost.find({ accountId: { $in: igIds }, timestamp: { $gte: start, $lte: end } }).lean()
        : [],
      igIds.length
        ? InstagramInsight.find({ accountId: { $in: igIds }, date: { $gte: start, $lte: end } }).lean()
        : [],
      ytIds.length
        ? YoutubeInsight.find({ accountId: { $in: ytIds }, date: { $gte: start, $lte: end } }).lean()
        : [],
    ]);

    const brands = companies.map((comp) => {
      const keys = new Set(
        [comp.id, comp._id?.toString(), comp.name].filter(Boolean).map(normalizeText),
      );
      const match = (d) => keys.has(normalizeText(d?.companyId));
      const igAcct = igAccounts.find(match);
      const ytAcct = ytAccounts.find(match);
      const ga = gaProperties.find(match);

      const bPosts = igAcct ? igPosts.filter((p) => String(p.accountId) === String(igAcct._id)) : [];
      const bIgIns = igAcct ? igInsights.filter((i) => String(i.accountId) === String(igAcct._id)) : [];
      const bYtIns = ytAcct ? ytInsights.filter((i) => String(i.accountId) === String(ytAcct._id)) : [];

      const likes = bPosts.reduce((s, p) => s + (p.likes || 0), 0);
      const comments = bPosts.reduce((s, p) => s + (p.comments || 0), 0);
      const reach = bIgIns.reduce((s, i) => s + (i.reach || 0), 0);
      const ytViews = bYtIns.reduce((s, i) => s + (i.views || 0), 0);
      const ytSubs = bYtIns.reduce((s, i) => s + (i.subscribersGained || 0), 0);

      const topPosts = [...bPosts]
        .sort((a, b) => (b.likes || 0) + (b.comments || 0) - ((a.likes || 0) + (a.comments || 0)))
        .slice(0, 3)
        .map((p) => ({
          type: p.mediaType || "IMAGE",
          caption: (p.caption || "").slice(0, 80),
          likes: p.likes || 0,
          comments: p.comments || 0,
          engagement: (p.likes || 0) + (p.comments || 0),
          permalink: p.permalink || "",
        }));

      return {
        brand: comp.name,
        ga4Configured: Boolean(ga),
        ga4PropertyName: ga?.propertyName || null,
        instagramConnected: Boolean(igAcct),
        instagram: {
          posts: bPosts.length,
          reels: bPosts.filter((p) => p.mediaType === "VIDEO").length,
          likes,
          comments,
          totalEngagement: likes + comments,
          reach,
          engagementRate: reach > 0 ? +(((likes + comments) / reach) * 100).toFixed(2) : 0,
          topPosts,
        },
        youtubeConnected: Boolean(ytAcct),
        youtube: { views: ytViews, subscribersGained: ytSubs },
      };
    });

    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      brands,
    };
  } catch (err) {
    console.error("Error in executeGetSocialEngagement:", err);
    return { error: err.message };
  }
}

// Tool 8: Paid Ads Report (Meta Ads & Google Ads campaigns, spend, clicks, conversions, ROAS)
async function executeGetPaidAdsReport(params = {}) {
  try {
    const compQuery = { active: { $ne: false } };
    if (params.companyName && params.companyName !== "all") {
      const rx = new RegExp(escapeRegex(params.companyName), "i");
      compQuery.$or = [{ name: rx }, { id: rx }];
    }
    const [companies, configs] = await Promise.all([
      Company.find(compQuery).lean(),
      BrandAdConfig.find({}).lean(),
    ]);

    const brands = companies.map((comp) => {
      const keys = new Set(
        [comp.id, comp._id?.toString(), comp.name].filter(Boolean).map(normalizeText),
      );
      const cfg = configs.find((c) => keys.has(normalizeText(c.companyId)));
      const metaSnap = cfg?.metaAdsSnapshot || {};
      const googleSnap = cfg?.googleAdsSnapshot || {};

      return {
        brand: comp.name,
        metaAds: {
          configured: Boolean(cfg?.metaAds?.enabled && cfg?.metaAds?.adAccountId),
          lastSyncStatus: cfg?.metaAds?.lastSyncStatus || "idle",
          lastSyncedAt: cfg?.metaAds?.lastSyncedAt || null,
          spend: metaSnap.spend || 0,
          impressions: metaSnap.impressions || 0,
          clicks: metaSnap.clicks || 0,
          ctr: metaSnap.ctr || 0,
          cpc: metaSnap.cpc || 0,
          conversions: metaSnap.conversions || 0,
          costPerConversion: metaSnap.costPerConversion || 0,
          roas: metaSnap.roas || 0,
          topCampaigns: (metaSnap.campaigns || [])
            .sort((a, b) => (b.spend || 0) - (a.spend || 0))
            .slice(0, 5)
            .map((c) => ({
              name: c.name,
              status: c.status,
              spend: c.spend || 0,
              clicks: c.clicks || 0,
              conversions: c.conversions || 0,
              roas: c.roas || 0,
            })),
        },
        googleAds: {
          configured: Boolean(cfg?.googleAds?.enabled && cfg?.googleAds?.customerId),
          lastSyncStatus: cfg?.googleAds?.lastSyncStatus || "idle",
          lastSyncedAt: cfg?.googleAds?.lastSyncedAt || null,
          spend: googleSnap.spend || 0,
          impressions: googleSnap.impressions || 0,
          clicks: googleSnap.clicks || 0,
          conversions: googleSnap.conversions || 0,
          roas: googleSnap.roas || 0,
        },
      };
    });

    return { totalBrands: brands.length, brands };
  } catch (err) {
    console.error("Error in executeGetPaidAdsReport:", err);
    return { error: err.message };
  }
}

// Tool 9: Automated Employee-to-Intern Delegations Summary
async function executeGetDelegationsSummary(params = {}) {
  try {
    const query = { "delegations.0": { $exists: true } };
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) query.companyId = { $in: buildCompanyMatchValues(comp) };
    }
    if (params.employeeName) {
      const user = await resolveUser(params.employeeName);
      if (user) {
        if (user.role === "intern") query["delegations.internId"] = String(user._id);
        else query.employeeId = user._id;
      }
    }

    const [targets, users] = await Promise.all([
      EmployeeTarget.find(query)
        .populate("employeeId", "name role")
        .populate("templateId", "name department")
        .lean(),
      User.find({}).select("name role isBlocked").lean(),
    ]);

    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const rules = targets.slice(0, 40).map((t) => ({
      brand: t.companyId,
      department: t.targetType,
      target: t.templateId?.name || t.customName || t.targetType,
      frequency: t.frequency,
      status: t.status,
      assignedBy: t.employeeId?.name || "Unknown",
      targetGoal: t.targetGoal,
      delegations: (t.delegations || []).map((d) => {
        const intern = userMap.get(String(d.internId));
        return {
          intern: intern?.name || "Unknown Intern",
          isBlocked: Boolean(intern?.isBlocked),
          targetQuantity: d.targetQuantity,
        };
      }),
    }));

    return {
      totalDelegatedTargets: targets.length,
      returned: rules.length,
      hasMore: targets.length > rules.length,
      rules,
    };
  } catch (err) {
    console.error("Error in executeGetDelegationsSummary:", err);
    return { error: err.message };
  }
}

// Tool 10: Tracked Links & Lead Funnel Summary
async function executeGetLinkAndLeadFunnel(params = {}) {
  try {
    const now = new Date();
    const start = params.startDate
      ? parseTaskDate(params.startDate)
      : new Date(now.getFullYear(), now.getMonth(), 1);
    const end = params.endDate
      ? parseTaskDate(params.endDate)
      : new Date(now.getFullYear(), now.getMonth() + 1, 0);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const linkFilter = { isActive: true };
    const leadFilter = { createdAt: { $gte: start, $lte: end } };
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) {
        const matcher = { $in: buildCompanyMatchValues(comp) };
        linkFilter.companyId = matcher;
        leadFilter.companyId = matcher;
      }
    }

    const [links, leads] = await Promise.all([
      TrackedLink.find(linkFilter).lean(),
      Lead.find(leadFilter).lean(),
    ]);
    const linkIds = links.map((l) => l._id);
    const clicks = linkIds.length
      ? await LinkClick.find({ linkId: { $in: linkIds }, createdAt: { $gte: start, $lte: end } }).lean()
      : [];

    const clicksByPlatform = {};
    const clicksByLink = {};
    clicks.forEach((c) => {
      const plat = c.platform || "direct";
      clicksByPlatform[plat] = (clicksByPlatform[plat] || 0) + 1;
      const lid = String(c.linkId);
      clicksByLink[lid] = (clicksByLink[lid] || 0) + 1;
    });

    const leadsByStage = {};
    const leadsBySource = {};
    let converted = 0;
    let totalDealValue = 0;
    leads.forEach((l) => {
      const st = l.status || "new";
      leadsByStage[st] = (leadsByStage[st] || 0) + 1;
      const src = l.source || "unknown";
      leadsBySource[src] = (leadsBySource[src] || 0) + 1;
      if (st === "converted") {
        converted += 1;
        totalDealValue += Number(l.dealValue || 0);
      }
    });

    const topLinks = links
      .map((l) => ({
        title: l.title,
        platform: l.platform,
        campaign: l.campaign,
        clicks: clicksByLink[String(l._id)] || 0,
      }))
      .sort((a, b) => b.clicks - a.clicks)
      .slice(0, 5);

    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      links: {
        totalActiveLinks: links.length,
        totalClicks: clicks.length,
        byPlatform: clicksByPlatform,
        topLinks,
      },
      leads: {
        total: leads.length,
        converted,
        conversionRate: leads.length > 0 ? Math.round((converted / leads.length) * 100) : 0,
        totalDealValue,
        byStage: leadsByStage,
        bySource: leadsBySource,
      },
    };
  } catch (err) {
    console.error("Error in executeGetLinkAndLeadFunnel:", err);
    return { error: err.message };
  }
}

// Tool 11: Holidays & Working Days Schedule
async function executeGetHolidaysAndSchedule(params = {}) {
  try {
    const now = new Date();
    const year = Number(params.year) || now.getFullYear();
    const month = params.month ? Number(params.month) - 1 : now.getMonth();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const holidays = await Holiday.find({}).lean();
    const monthStart = new Date(year, month, 1, 0, 0, 0, 0);
    const monthEnd = new Date(year, month + 1, 0, 23, 59, 59, 999);

    const monthHolidays = holidays
      .filter((h) => h.date && new Date(h.date) >= monthStart && new Date(h.date) <= monthEnd)
      .map((h) => ({
        name: h.name || h.title || "Holiday",
        date: new Date(h.date).toISOString().split("T")[0],
      }));
    const holidaySet = new Set(monthHolidays.map((h) => h.date));

    let workingDays = 0;
    const sundays = [];
    let secondSaturday = null;
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(year, month, day, 12, 0, 0);
      const ymd = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (d.getDay() === 0) {
        sundays.push(ymd);
        continue;
      }
      if (d.getDay() === 6 && day >= 8 && day <= 14) {
        secondSaturday = ymd;
        continue;
      }
      if (holidaySet.has(ymd)) continue;
      workingDays += 1;
    }

    return {
      month: `${year}-${String(month + 1).padStart(2, "0")}`,
      totalDays: daysInMonth,
      workingDays,
      secondSaturday,
      sundaysCount: sundays.length,
      holidays: monthHolidays,
    };
  } catch (err) {
    console.error("Error in executeGetHolidaysAndSchedule:", err);
    return { error: err.message };
  }
}

// Tool 12: People Directory (names & details grouped by role and active/blocked status)
async function executeGetPeopleDirectory(params = {}) {
  try {
    const filter = {};
    if (params.role && params.role !== "all") {
      filter.role = params.role.toLowerCase();
    }
    if (params.status === "active") {
      filter.isBlocked = { $ne: true };
    } else if (params.status === "blocked") {
      filter.isBlocked = true;
    }
    if (params.department && params.department !== "all") {
      filter.department = { $in: [new RegExp(`^${escapeRegex(params.department)}$`, "i")] };
    }

    const users = await User.find(filter)
      .select("name email role department assignedCompanies isBlocked blockedAt")
      .sort({ role: 1, name: 1 })
      .lean();

    const formatPerson = (u) => ({
      name: u.name,
      email: u.email,
      role: u.role || "employee",
      status: u.isBlocked ? "blocked" : "active",
      departments: u.department || [],
      assignedBrands: u.assignedCompanies || [],
      ...(u.isBlocked && u.blockedAt
        ? { blockedAt: new Date(u.blockedAt).toISOString().split("T")[0] }
        : {}),
    });

    const formatted = users.map(formatPerson);

    return {
      totalMatching: formatted.length,
      activeEmployees: formatted.filter((u) => u.role === "employee" && u.status === "active"),
      blockedEmployees: formatted.filter((u) => u.role === "employee" && u.status === "blocked"),
      activeInterns: formatted.filter((u) => u.role === "intern" && u.status === "active"),
      blockedInterns: formatted.filter((u) => u.role === "intern" && u.status === "blocked"),
      managers: formatted.filter((u) => u.role === "manager"),
    };
  } catch (err) {
    console.error("Error in executeGetPeopleDirectory:", err);
    return { error: err.message };
  }
}

// Tool 13: Missed & Pending Tasks Drill-Down (grouped cleanly by brand & employee)
async function executeGetMissedAndPendingTasks(params = {}) {
  try {
    const now = new Date();
    const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const defaultEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const start = params.startDate ? parseTaskDate(params.startDate) : defaultStart;
    const end = params.endDate ? parseTaskDate(params.endDate) : defaultEnd;
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const filter = { isArchived: { $ne: true }, dueDate: { $gte: start, $lte: end } };
    if (params.department && params.department !== "all") {
      filter.department = new RegExp(`^${escapeRegex(params.department)}$`, "i");
    }
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) filter.companyId = { $in: buildCompanyMatchValues(comp) };
    }
    if (params.employeeName) {
      const user = await resolveUser(params.employeeName);
      if (user) {
        const uid = String(user._id);
        filter.$or = [
          { employeeId: uid },
          { employeeId: user._id },
          { assignedTo: new RegExp(`^${escapeRegex(user.email)}$`, "i") },
          { "subTasks.assignedToInternId": uid },
        ];
      }
    }

    const [tasks, users] = await Promise.all([
      Task.find(filter).select("title department companyId employeeId assignedTo dueDate status dailyExpiry frequency").lean(),
      User.find({}).select("name email role").lean(),
    ]);
    const userById = new Map(users.map((u) => [String(u._id), u.name]));
    const userByEmail = new Map(users.map((u) => [normalizeText(u.email), u.name]));

    const missed = [];
    const pending = [];
    tasks.forEach((t) => {
      if (isTaskCompleted(t)) return;
      const item = {
        title: t.title,
        department: t.department,
        brand: t.companyId,
        employee: userById.get(String(t.employeeId)) || userByEmail.get(normalizeText(t.assignedTo)) || "Unassigned",
        dueDate: t.dueDate ? new Date(t.dueDate).toISOString().split("T")[0] : "",
        frequency: t.frequency || "Daily",
        dailyExpiry: Boolean(t.dailyExpiry),
      };
      if (isTaskMissed(t, now)) missed.push(item);
      else if (isTaskToday(t, now)) pending.push(item);
    });

    const mode = normalizeText(params.type) || "both";
    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      missedCount: missed.length,
      pendingCount: pending.length,
      ...(mode === "missed" || mode === "both" ? { missedSample: missed.slice(0, 25) } : {}),
      ...(mode === "pending" || mode === "both" ? { pendingSample: pending.slice(0, 25) } : {}),
      note: "dailyExpiry=true past-due tasks are Missed; dailyExpiry=false incomplete tasks remain Pending.",
    };
  } catch (err) {
    console.error("Error in executeGetMissedAndPendingTasks:", err);
    return { error: err.message };
  }
}

// Tool 14: Task Templates Catalog
async function executeGetTaskTemplates(params = {}) {
  try {
    const filter = {};
    if (params.department && params.department !== "all") {
      filter.department = new RegExp(`^${escapeRegex(params.department)}$`, "i");
    }
    const templates = await TaskTemplate.find(filter).sort({ department: 1, name: 1 }).lean();
    const byDepartment = {};
    templates.forEach((t) => {
      const dept = t.department || "Other";
      if (!byDepartment[dept]) byDepartment[dept] = [];
      byDepartment[dept].push({
        name: t.name,
        dailyExpiry: Boolean(t.dailyExpiry),
        defaultFrequency: t.frequency || t.defaultFrequency || null,
      });
    });
    return { totalTemplates: templates.length, byDepartment };
  } catch (err) {
    console.error("Error in executeGetTaskTemplates:", err);
    return { error: err.message };
  }
}

// Tool 15: Notifications & API Errors Summary
async function executeGetNotificationsSummary(params = {}) {
  try {
    const limit = Math.min(Math.max(parseInt(params.limit, 10) || 20, 1), 50);
    const filter = {};
    if (params.category && params.category !== "all") {
      filter.category = new RegExp(`^${escapeRegex(params.category)}$`, "i");
    }
    if (params.unreadOnly) {
      filter.isRead = { $ne: true };
    }
    const [total, unreadCount, recent, catStats] = await Promise.all([
      Notification.countDocuments(filter),
      Notification.countDocuments({ isRead: { $ne: true } }),
      Notification.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
      Notification.aggregate([{ $group: { _id: "$category", count: { $sum: 1 } } }]),
    ]);
    const byCategory = {};
    catStats.forEach((c) => {
      byCategory[c._id || "general"] = c.count;
    });
    return {
      total,
      unreadCount,
      byCategory,
      recent: recent.map((n) => ({
        title: n.title,
        message: (n.message || "").slice(0, 140),
        category: n.category || "general",
        severity: n.severity || "info",
        isRead: Boolean(n.isRead),
        createdAt: n.createdAt ? new Date(n.createdAt).toISOString().split("T")[0] : "",
      })),
    };
  } catch (err) {
    console.error("Error in executeGetNotificationsSummary:", err);
    return { error: err.message };
  }
}

// Tool 16: Side-by-Side Brand Comparison Matrix
async function executeGetBrandComparison(params = {}) {
  try {
    const now = new Date();
    const start = params.startDate
      ? parseTaskDate(params.startDate)
      : new Date(now.getFullYear(), now.getMonth(), 1);
    const end = params.endDate
      ? parseTaskDate(params.endDate)
      : new Date(now.getFullYear(), now.getMonth() + 1, 0);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const [companies, tasks, users, adConfigs, igAccounts, gaProps] = await Promise.all([
      Company.find({ active: { $ne: false } }).lean(),
      Task.find({ isArchived: { $ne: true }, dueDate: { $gte: start, $lte: end } }).lean(),
      User.find({ isBlocked: { $ne: true } }).select("assignedCompanies").lean(),
      BrandAdConfig.find({}).lean(),
      InstagramAccount.find({}).lean(),
      GaProperty.find({}).lean(),
    ]);

    const igIds = igAccounts.map((a) => a._id);
    const igPosts = igIds.length
      ? await InstagramPost.find({ accountId: { $in: igIds }, timestamp: { $gte: start, $lte: end } }).lean()
      : [];

    const comparison = companies
      .map((comp) => {
        const keys = new Set(
          [comp.id, comp._id?.toString(), comp.name].filter(Boolean).map(normalizeText),
        );
        const match = (d) => keys.has(normalizeText(d?.companyId));
        const bTasks = tasks.filter(match);
        const tStats = summarizeTasksExact(bTasks, now);
        const staffCount = users.filter((u) =>
          (u.assignedCompanies || []).some((ac) => keys.has(normalizeText(ac))),
        ).length;
        const ad = adConfigs.find(match);
        const ig = igAccounts.find(match);
        const bPosts = ig ? igPosts.filter((p) => String(p.accountId) === String(ig._id)) : [];
        const igEngagement = bPosts.reduce((s, p) => s + (p.likes || 0) + (p.comments || 0), 0);

        return {
          brand: comp.name,
          activeStaff: staffCount,
          tasksTotal: tStats.total,
          tasksCompleted: tStats.completed,
          tasksMissed: tStats.missed,
          tasksPending: tStats.pending,
          completionRate: tStats.completionRate,
          ga4Connected: gaProps.some(match),
          igConnected: Boolean(ig),
          igPosts: bPosts.length,
          igEngagement,
          metaAdsConfigured: Boolean(ad?.metaAds?.enabled && ad?.metaAds?.adAccountId),
          metaSpend: ad?.metaAdsSnapshot?.spend || 0,
          metaClicks: ad?.metaAdsSnapshot?.clicks || 0,
          metaConversions: ad?.metaAdsSnapshot?.conversions || 0,
        };
      })
      .sort((a, b) => b.tasksTotal - a.tasksTotal);

    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      totalBrands: comparison.length,
      comparison,
    };
  } catch (err) {
    console.error("Error in executeGetBrandComparison:", err);
    return { error: err.message };
  }
}

// Tool 17: Monthly Comparison (side-by-side across last N months)
async function executeGetMonthlyComparison(params = {}) {
  try {
    const monthsBack = Math.min(Math.max(Number(params.months) || 2, 2), 6);
    const now = new Date();
    const baseFilter = { isArchived: { $ne: true } };
    if (params.department && params.department !== "all") {
      baseFilter.department = new RegExp(`^${escapeRegex(params.department)}$`, "i");
    }
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) baseFilter.companyId = { $in: buildCompanyMatchValues(comp) };
    }
    let matchedUser = null;
    if (params.employeeName) {
      matchedUser = await resolveUser(params.employeeName);
      if (matchedUser) {
        const uid = String(matchedUser._id);
        baseFilter.$or = [
          { employeeId: uid },
          { employeeId: matchedUser._id },
          { assignedTo: new RegExp(`^${escapeRegex(matchedUser.email)}$`, "i") },
          { "subTasks.assignedToInternId": uid },
        ];
      }
    }

    const monthly = [];
    for (let offset = monthsBack - 1; offset >= 0; offset--) {
      const start = new Date(now.getFullYear(), now.getMonth() - offset, 1, 0, 0, 0, 0);
      const end = new Date(now.getFullYear(), now.getMonth() - offset + 1, 0, 23, 59, 59, 999);
      const label = start.toLocaleDateString("en-US", { month: "long", year: "numeric" });
      const tasks = await Task.find({ ...baseFilter, dueDate: { $gte: start, $lte: end } }).lean();
      const stats = summarizeTasksExact(
        tasks,
        now,
        matchedUser?.role === "intern" ? String(matchedUser._id) : null,
      );
      monthly.push({
        month: label,
        startDate: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-01`,
        endDate: `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, "0")}-${String(end.getDate()).padStart(2, "0")}`,
        ...stats,
      });
    }

    const prev = monthly[monthly.length - 2];
    const curr = monthly[monthly.length - 1];
    const pctChange = (c, p) => (p > 0 ? Math.round(((c - p) / p) * 100) : c > 0 ? 100 : 0);

    return {
      scope: {
        brand: params.companyName || "All Brands",
        person: matchedUser ? matchedUser.name : "All Staff",
        department: params.department || "All Departments",
      },
      monthly,
      changeLatestVsPrevious: {
        totalGrowthPct: pctChange(curr.total, prev.total),
        completedGrowthPct: pctChange(curr.completed, prev.completed),
        completionRateDiff: curr.completionRate - prev.completionRate,
        missedGrowthPct: pctChange(curr.missed, prev.missed),
      },
    };
  } catch (err) {
    console.error("Error in executeGetMonthlyComparison:", err);
    return { error: err.message };
  }
}

// Tool 18: Compare Specific Employees or Interns Side-by-Side
async function executeComparePeople(params = {}) {
  try {
    const names = Array.isArray(params.names) ? params.names.filter(Boolean) : [];
    const now = new Date();
    const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const defaultEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const start = params.startDate ? parseTaskDate(params.startDate) : defaultStart;
    const end = params.endDate ? parseTaskDate(params.endDate) : defaultEnd;
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    let users = [];
    if (names.length > 0) {
      const resolved = await Promise.all(names.map((n) => resolveUser(n)));
      users = resolved.filter(Boolean);
    } else {
      const roleFilter =
        params.role && params.role !== "all"
          ? params.role.toLowerCase()
          : { $in: ["employee", "intern"] };
      users = await User.find({ role: roleFilter, isBlocked: { $ne: true } })
        .select("name email role department assignedCompanies isBlocked")
        .lean();
    }

    const tasks = await Task.find({
      isArchived: { $ne: true },
      dueDate: { $gte: start, $lte: end },
    }).lean();

    const getRating = (rate) => {
      if (rate >= 90) return "Excellent (5★)";
      if (rate >= 75) return "Good (4★)";
      if (rate >= 60) return "Average (3★)";
      if (rate >= 40) return "Below Avg (2★)";
      return "Needs Work (1★)";
    };

    const comparison = users
      .map((u) => {
        const uid = String(u._id);
        const uEmail = normalizeText(u.email);
        const uTasks = tasks.filter((t) => {
          if (String(t.employeeId) === uid) return true;
          if (uEmail && normalizeText(t.assignedTo) === uEmail) return true;
          if (Array.isArray(t.subTasks)) {
            return t.subTasks.some((st) => String(st.assignedToInternId) === uid);
          }
          return false;
        });
        const stats = summarizeTasksExact(uTasks, now, u.role === "intern" ? uid : null);
        return {
          name: u.name,
          role: u.role,
          status: u.isBlocked ? "blocked" : "active",
          departments: u.department || [],
          assignedBrandsCount: (u.assignedCompanies || []).length,
          ...stats,
          rating: getRating(stats.completionRate),
        };
      })
      .sort((a, b) => b.completionRate - a.completionRate || b.completed - a.completed);

    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      comparedCount: comparison.length,
      comparison,
    };
  } catch (err) {
    console.error("Error in executeComparePeople:", err);
    return { error: err.message };
  }
}

// Tool 19: Executive Performance Report Summary (with Star Rating)
async function executeGetPerformanceReport(params = {}) {
  try {
    const now = new Date();
    const period = params.period || "this-month";
    let start;
    let end;
    if (params.startDate && params.endDate) {
      start = parseTaskDate(params.startDate);
      end = parseTaskDate(params.endDate);
    } else if (period === "last-month") {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      end = new Date(now.getFullYear(), now.getMonth(), 0);
    } else {
      start = new Date(now.getFullYear(), now.getMonth(), 1);
      end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    }
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const taskFilter = { isArchived: { $ne: true }, dueDate: { $gte: start, $lte: end } };
    let matchedCompany = null;
    if (params.companyName && params.companyName !== "all") {
      matchedCompany = await resolveCompany(params.companyName);
      if (matchedCompany) taskFilter.companyId = { $in: buildCompanyMatchValues(matchedCompany) };
    }
    let matchedUser = null;
    if (params.employeeName) {
      matchedUser = await resolveUser(params.employeeName);
      if (matchedUser) {
        const uid = String(matchedUser._id);
        taskFilter.$or = [
          { employeeId: uid },
          { employeeId: matchedUser._id },
          { assignedTo: new RegExp(`^${escapeRegex(matchedUser.email)}$`, "i") },
          { "subTasks.assignedToInternId": uid },
        ];
      }
    }

    const tasks = await Task.find(taskFilter).lean();
    const stats = summarizeTasksExact(
      tasks,
      now,
      matchedUser?.role === "intern" ? String(matchedUser._id) : null,
    );
    const getRating = (rate) => {
      if (rate >= 90) return "Excellent (5★)";
      if (rate >= 75) return "Good (4★)";
      if (rate >= 60) return "Average (3★)";
      if (rate >= 40) return "Below Avg (2★)";
      return "Needs Work (1★)";
    };

    const byDepartment = {};
    ["SMM", "SEO", "Content", "Sales", "Creative"].forEach((dept) => {
      const dTasks = tasks.filter((t) => normalizeText(t.department) === normalizeText(dept));
      if (dTasks.length > 0) {
        byDepartment[dept] = summarizeTasksExact(
          dTasks,
          now,
          matchedUser?.role === "intern" ? String(matchedUser._id) : null,
        );
      }
    });

    return {
      reportPeriod: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      scope: {
        brand: matchedCompany ? matchedCompany.name : "All Brands",
        person: matchedUser ? `${matchedUser.name} (${matchedUser.role})` : "All Staff",
      },
      summary: stats,
      rating: getRating(stats.completionRate),
      byDepartment,
    };
  } catch (err) {
    console.error("Error in executeGetPerformanceReport:", err);
    return { error: err.message };
  }
}

// Tool 20: Live Google Analytics (GA4) Summary for Connected Brands
async function executeGetGa4Analytics(params = {}) {
  try {
    const now = new Date();
    const startStr =
      params.startDate ||
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    const endStr =
      params.endDate ||
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    const [companies, gaProps, googleAccts] = await Promise.all([
      Company.find({ active: { $ne: false } }).lean(),
      GaProperty.find({}).lean(),
      GoogleAccount.find({}).lean(),
    ]);

    const targetCompanies =
      params.companyName && params.companyName !== "all"
        ? companies.filter((c) => {
            const q = normalizeText(params.companyName);
            return normalizeText(c.name).includes(q) || normalizeText(c.id).includes(q);
          })
        : companies;

    const results = targetCompanies.map((comp) => {
      const keys = new Set(
        [comp.id, comp._id?.toString(), comp.name].filter(Boolean).map(normalizeText),
      );
      const match = (d) => keys.has(normalizeText(d?.companyId));
      const prop = gaProps.find(match);
      const acct = googleAccts.find(match);
      return {
        brand: comp.name,
        googleConnected: Boolean(acct),
        googleEmail: acct?.email || null,
        ga4PropertyConfigured: Boolean(prop),
        propertyId: prop?.propertyId || null,
        propertyName: prop?.propertyName || null,
      };
    });

    return {
      dateRange: `${startStr} to ${endStr}`,
      connectedCount: results.filter((r) => r.ga4PropertyConfigured).length,
      brands: results,
      note: "For live GA4 traffic charts, open Business Intelligence → Marketing → GA4. Live GA4 totals are served by GET /api/google/analytics/overview?companyId=<id>.",
    };
  } catch (err) {
    console.error("Error in executeGetGa4Analytics:", err);
    return { error: err.message };
  }
}

// Tool 21: Target Achievement (EmployeeTarget vs Completed Task Quantities)
async function executeGetTargetAchievement(params = {}) {
  try {
    const query = { isLegacyInternData: { $ne: true } };
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) query.companyId = { $in: buildCompanyMatchValues(comp) };
    }
    if (params.employeeName) {
      const user = await resolveUser(params.employeeName);
      if (user) query.employeeId = user._id;
    }
    if (params.department && params.department !== "all") {
      query.targetType = new RegExp(`^${escapeRegex(params.department)}$`, "i");
    }
    if (params.status && params.status !== "all") {
      query.status = new RegExp(`^${escapeRegex(params.status)}$`, "i");
    }

    const targets = await EmployeeTarget.find(query)
      .populate("employeeId", "name role isBlocked")
      .populate("templateId", "name department")
      .sort({ endDate: -1 })
      .limit(50)
      .lean();

    const items = targets.map((t) => ({
      employee: t.employeeId?.name || "Unknown",
      role: t.employeeId?.role || "employee",
      brand: t.companyId,
      department: t.targetType,
      target: t.templateId?.name || t.customName || t.targetType,
      frequency: t.frequency,
      targetGoal: t.targetGoal || null,
      monthlyTarget: t.monthlyTarget || 0,
      currentValue: t.currentValue || 0,
      status: t.status,
      startDate: t.startDate ? new Date(t.startDate).toISOString().split("T")[0] : "",
      endDate: t.endDate ? new Date(t.endDate).toISOString().split("T")[0] : "",
      delegationsCount: (t.delegations || []).length,
    }));

    return {
      totalReturned: items.length,
      byStatus: {
        inProgress: items.filter((i) => i.status === "In Progress").length,
        completed: items.filter((i) => i.status === "Completed").length,
        failed: items.filter((i) => i.status === "Failed").length,
      },
      targets: items,
    };
  } catch (err) {
    console.error("Error in executeGetTargetAchievement:", err);
    return { error: err.message };
  }
}

// Tool 22: Tracked Videos Summary
async function executeGetTrackedVideos(params = {}) {
  try {
    const filter = {};
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) filter.companyId = { $in: buildCompanyMatchValues(comp) };
    }
    const videos = await TrackedVideo.find(filter)
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const claimed = videos.filter((v) => Boolean(v.claimedBy));
    return {
      totalVideos: videos.length,
      claimedCount: claimed.length,
      unclaimedCount: videos.length - claimed.length,
      videos: videos.slice(0, 20).map((v) => ({
        title: v.title || v.name || "Video",
        brand: v.companyId || "",
        platform: v.platform || "",
        claimed: Boolean(v.claimedBy),
        status: v.status || "",
      })),
    };
  } catch (err) {
    console.error("Error in executeGetTrackedVideos:", err);
    return { error: err.message };
  }
}

// Tool 23: Department Comparison (all 5 departments side-by-side)
async function executeGetDepartmentComparison(params = {}) {
  try {
    const now = new Date();
    const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const defaultEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const start = params.startDate ? parseTaskDate(params.startDate) : defaultStart;
    const end = params.endDate ? parseTaskDate(params.endDate) : defaultEnd;
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);

    const taskFilter = { isArchived: { $ne: true }, dueDate: { $gte: start, $lte: end } };
    if (params.companyName && params.companyName !== "all") {
      const comp = await resolveCompany(params.companyName);
      if (comp) taskFilter.companyId = { $in: buildCompanyMatchValues(comp) };
    }

    const [tasks, users, templates] = await Promise.all([
      Task.find(taskFilter).lean(),
      User.find({ isBlocked: { $ne: true } }).select("role department").lean(),
      TaskTemplate.find({}).select("department").lean(),
    ]);

    const depts = ["SMM", "SEO", "Content", "Sales", "Creative"];
    const comparison = depts.map((dept) => {
      const key = normalizeText(dept);
      const dTasks = tasks.filter((t) => normalizeText(t.department) === key);
      const stats = summarizeTasksExact(dTasks, now);
      const staffCount = users.filter((u) =>
        (u.department || []).some((d) => normalizeText(d) === key),
      ).length;
      const templateCount = templates.filter((t) => normalizeText(t.department) === key).length;
      return { department: dept, activeStaff: staffCount, templates: templateCount, ...stats };
    });

    return {
      dateRange: `${start.toISOString().split("T")[0]} to ${end.toISOString().split("T")[0]}`,
      comparison,
    };
  } catch (err) {
    console.error("Error in executeGetDepartmentComparison:", err);
    return { error: err.message };
  }
}

// Tool 24: Integration Health Audit (per brand: GA4, YouTube, Instagram, Meta Ads, Google Ads)
async function executeGetIntegrationStatus() {
  try {
    const [companies, googleAccts, gaProps, ytAccts, igAccts, adConfigs] = await Promise.all([
      Company.find({ active: { $ne: false } }).lean(),
      GoogleAccount.find({}).lean(),
      GaProperty.find({}).lean(),
      YoutubeAccount.find({}).lean(),
      InstagramAccount.find({}).lean(),
      BrandAdConfig.find({}).lean(),
    ]);

    const audit = companies.map((comp) => {
      const keys = new Set(
        [comp.id, comp._id?.toString(), comp.name].filter(Boolean).map(normalizeText),
      );
      const match = (d) => keys.has(normalizeText(d?.companyId));
      const ad = adConfigs.find(match);
      return {
        brand: comp.name,
        googleOAuth: googleAccts.some(match),
        ga4Property: gaProps.some(match),
        youtube: ytAccts.some(match),
        instagramMeta: igAccts.some(match),
        metaAds: {
          configured: Boolean(ad?.metaAds?.enabled && ad?.metaAds?.adAccountId),
          lastSyncStatus: ad?.metaAds?.lastSyncStatus || "idle",
          lastSyncError: ad?.metaAds?.lastSyncError || "",
        },
        googleAds: {
          configured: Boolean(ad?.googleAds?.enabled && ad?.googleAds?.customerId),
          lastSyncStatus: ad?.googleAds?.lastSyncStatus || "idle",
          lastSyncError: ad?.googleAds?.lastSyncError || "",
        },
      };
    });

    return {
      totalBrands: audit.length,
      summary: {
        googleConnected: audit.filter((a) => a.googleOAuth).length,
        ga4Configured: audit.filter((a) => a.ga4Property).length,
        youtubeConnected: audit.filter((a) => a.youtube).length,
        instagramConnected: audit.filter((a) => a.instagramMeta).length,
        metaAdsConfigured: audit.filter((a) => a.metaAds.configured).length,
        googleAdsConfigured: audit.filter((a) => a.googleAds.configured).length,
      },
      audit,
    };
  } catch (err) {
    console.error("Error in executeGetIntegrationStatus:", err);
    return { error: err.message };
  }
}

// Tool 25: One-Shot Executive Briefing (covers entire GoalX workspace in 1 call)
async function executeGetExecutiveBriefing(params = {}) {
  try {
    const [
      users,
      tasks,
      monthly,
      staff,
      brands,
      social,
      ads,
      funnel,
      integrations,
      unreadAlerts,
    ] = await Promise.all([
      executeGetUserSummary({}),
      executeGetTaskSummary({ period: params.period || "this-month" }),
      executeGetMonthlyComparison({ months: 2 }),
      executeGetStaffPerformance({ period: params.period || "this-month" }),
      executeGetBrandComparison({}),
      executeGetSocialEngagement({}),
      executeGetPaidAdsReport({}),
      executeGetLinkAndLeadFunnel({}),
      executeGetIntegrationStatus(),
      Notification.countDocuments({ isRead: { $ne: true } }),
    ]);

    return {
      generatedAt: new Date().toISOString().split("T")[0],
      workforce: users,
      tasks: tasks.summary,
      tasksByDepartment: tasks.byDepartment,
      monthOverMonth: monthly.changeLatestVsPrevious,
      topPerformers: (staff.rankings || []).slice(0, 5),
      brandHighlights: (brands.comparison || []).slice(0, 10),
      socialTotals: {
        totalIgPosts: (social.brands || []).reduce((s, b) => s + (b.instagram?.posts || 0), 0),
        totalIgEngagement: (social.brands || []).reduce(
          (s, b) => s + (b.instagram?.totalEngagement || 0),
          0,
        ),
      },
      adsTotals: {
        totalMetaSpend: (ads.brands || []).reduce((s, b) => s + (b.metaAds?.spend || 0), 0),
        totalMetaClicks: (ads.brands || []).reduce((s, b) => s + (b.metaAds?.clicks || 0), 0),
        totalMetaConversions: (ads.brands || []).reduce(
          (s, b) => s + (b.metaAds?.conversions || 0),
          0,
        ),
      },
      funnel,
      integrations: integrations.summary,
      unreadAlerts,
    };
  } catch (err) {
    console.error("Error in executeGetExecutiveBriefing:", err);
    return { error: err.message };
  }
}

// --- Tools Declarations for Gemini Function Calling ---
const tools = [
  {
    functionDeclarations: [
      {
        name: "get_ga4_analytics",
        description:
          "Check Google Analytics (GA4) connection status, connected Google email, propertyId, and propertyName per brand.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_target_achievement",
        description:
          "Get assigned EmployeeTarget goals (monthlyTarget, targetGoal, status, delegationsCount) filtered by brand, employee, department, or status.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
            employeeName: { type: "STRING", description: "Optional employee name" },
            department: { type: "STRING", description: "Optional department" },
            status: { type: "STRING", description: "'In Progress', 'Completed', 'Failed', or 'all'" },
          },
        },
      },
      {
        name: "get_tracked_videos",
        description:
          "Get tracked videos summary including total, claimed vs unclaimed counts, and recent videos.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
          },
        },
      },
      {
        name: "get_department_comparison",
        description:
          "Compare all 5 departments (SMM, SEO, Content, Sales, Creative) side-by-side across active staff, templates, tasks, completion rate, missed, and pending counts.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_integration_status",
        description:
          "Audit connection health and sync errors across ALL brands for Google OAuth, GA4, YouTube, Instagram/Meta, Meta Ads, and Google Ads.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "get_executive_briefing",
        description:
          "One-shot complete executive briefing combining workforce, tasks, MoM trends, top performers, brands, social engagement, paid ads, links/leads funnel, integrations, and unread alerts. ALWAYS use for 'full report', 'overall status', or 'executive summary'.",
        parameters: {
          type: "OBJECT",
          properties: {
            period: { type: "STRING", description: "'this-month' (default) or 'last-month'" },
          },
        },
      },
      {
        name: "get_monthly_comparison",
        description:
          "Compare task totals, completed, missed, pending, and completion rate month-over-month across the last 2 to 6 months (optionally filtered by brand, employee, intern, or department).",
        parameters: {
          type: "OBJECT",
          properties: {
            months: { type: "INTEGER", description: "How many months to compare (2 to 6, default 2)" },
            companyName: { type: "STRING", description: "Optional brand name" },
            employeeName: { type: "STRING", description: "Optional employee or intern name" },
            department: { type: "STRING", description: "Optional department" },
          },
        },
      },
      {
        name: "compare_people",
        description:
          "Compare specific employees or interns side-by-side (or all active staff of a role) with exact task counts, completion rate, and star rating.",
        parameters: {
          type: "OBJECT",
          properties: {
            names: { type: "ARRAY", items: { type: "STRING" }, description: "Optional list of names to compare (e.g. ['Shravan', 'Siva'])" },
            role: { type: "STRING", description: "Optional: 'employee', 'intern', or 'all'" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_performance_report",
        description:
          "Generate a structured performance report with star rating (Excellent/Good/Average/Below Avg/Needs Work) and department breakdown for a brand, employee, intern, or entire company.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
            employeeName: { type: "STRING", description: "Optional employee or intern name" },
            period: { type: "STRING", description: "'this-month' or 'last-month'" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_missed_and_pending_tasks",
        description:
          "List exact missed (dailyExpiry=true past-due) and pending (dailyExpiry=false incomplete) tasks with task title, brand, employee, and due date.",
        parameters: {
          type: "OBJECT",
          properties: {
            type: { type: "STRING", description: "'missed', 'pending', or 'both'" },
            companyName: { type: "STRING", description: "Optional brand name" },
            employeeName: { type: "STRING", description: "Optional employee or intern name" },
            department: { type: "STRING", description: "Optional department" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_task_templates",
        description:
          "List all configured task templates grouped by department including their dailyExpiry setting.",
        parameters: {
          type: "OBJECT",
          properties: {
            department: { type: "STRING", description: "Optional: 'SMM', 'SEO', 'Content', 'Sales', 'Creative', or 'all'" },
          },
        },
      },
      {
        name: "get_notifications_summary",
        description:
          "Get recent system notifications, unread count, counts by category, and API error alerts (Meta, Instagram, YouTube, GA4).",
        parameters: {
          type: "OBJECT",
          properties: {
            category: { type: "STRING", description: "Optional category filter" },
            unreadOnly: { type: "BOOLEAN", description: "If true, return only unread notifications" },
            limit: { type: "INTEGER", description: "Max items to return (default 20, max 50)" },
          },
        },
      },
      {
        name: "get_brand_comparison",
        description:
          "Compare ALL active brands side-by-side across tasks, completion rate, active staff, GA4, Instagram posts/engagement, and Meta Ads spend/clicks/conversions.",
        parameters: {
          type: "OBJECT",
          properties: {
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_people_directory",
        description:
          "List exact NAMES, roles, departments, assigned brands, emails, and blocked status grouped into activeEmployees, blockedEmployees, activeInterns, blockedInterns, and managers. ALWAYS use this when asked to list active/blocked employees, active/blocked interns, or the team directory.",
        parameters: {
          type: "OBJECT",
          properties: {
            role: { type: "STRING", description: "'employee', 'intern', 'manager', or 'all'" },
            status: { type: "STRING", description: "'active', 'blocked', or 'all'" },
            department: { type: "STRING", description: "Optional: 'seo', 'smm', 'content', 'sales', 'creative', or 'all'" },
          },
        },
      },
      {
        name: "get_social_engagement",
        description:
          "Get real Instagram posts, likes, comments, engagement rate, top posts, YouTube views/subs, and GA4 connection status across one or all brands.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name (omit or 'all' for all brands)" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_paid_ads_report",
        description:
          "Get Meta Ads & Google Ads spend, impressions, clicks, CTR, CPC, conversions/messaging results, ROAS, and top campaigns per brand.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name (omit or 'all' for all brands)" },
          },
        },
      },
      {
        name: "get_delegations_summary",
        description:
          "Get all automated employee-to-intern task delegation rules, target quantities, status, and whether delegated interns are active or blocked.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
            employeeName: { type: "STRING", description: "Optional employee or intern name" },
          },
        },
      },
      {
        name: "get_link_and_lead_funnel",
        description:
          "Get tracked link clicks by platform, top performing links, leads by stage/source, conversion rate, and total converted deal value.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_holidays_and_schedule",
        description:
          "Get holidays, 2nd Saturday, Sundays count, and total working days for a given month and year.",
        parameters: {
          type: "OBJECT",
          properties: {
            year: { type: "INTEGER", description: "Optional year (defaults to current year)" },
            month: { type: "INTEGER", description: "Optional month 1-12 (defaults to current month)" },
          },
        },
      },
      {
        name: "get_staff_performance",
        description:
          "Get ranked performance stats (total, completed, missed, today, upcoming, completionRate) for ALL active employees or interns in one call. ALWAYS use this when asked 'which intern is performing best', 'top employee', 'compare interns', or staff rankings.",
        parameters: {
          type: "OBJECT",
          properties: {
            role: { type: "STRING", description: "'intern', 'employee', or 'all'" },
            department: { type: "STRING", description: "Optional: 'SMM', 'SEO', 'Content', 'Sales', 'Creative', or 'all'" },
            period: { type: "STRING", description: "'this-month' (default), 'last-month', or 'all-time'" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_user_summary",
        description:
          "Get exact headcount and breakdown of users in GoalX CRM grouped by role (employee, intern, manager), status (active vs blocked), and department. ALWAYS use this when asked about staff headcounts.",
        parameters: {
          type: "OBJECT",
          properties: {
            role: { type: "STRING", description: "'employee', 'intern', 'manager', or 'all'" },
            department: { type: "STRING", description: "'seo', 'smm', 'content', 'sales', 'creative', or 'all'" },
          },
        },
      },
      {
        name: "get_task_summary",
        description:
          "Get exact mutually exclusive task counts (total, completed, missed, today, upcoming, completionRate) plus department breakdown for GoalX. ALWAYS use this when asked about task counts, completion rates, missed tasks, today's tasks, or upcoming tasks for any brand, employee, intern, or department.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name or slug (e.g. 'Petsfolio', 'Mini Cow')" },
            employeeName: { type: "STRING", description: "Optional employee or intern name" },
            department: { type: "STRING", description: "Optional: 'SMM', 'SEO', 'Content', 'Sales', 'Creative', or 'all'" },
            period: { type: "STRING", description: "'this-month' (default), 'last-month', 'today', or 'all-time'" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "get_brand_summary",
        description:
          "Get a complete summary of one or all brands in GoalX including task breakdown, assigned staff, leads, tracked link clicks, and Meta Ads / Google Ads integration status.",
        parameters: {
          type: "OBJECT",
          properties: {
            companyName: { type: "STRING", description: "Optional brand name (omit or 'all' for all brands)" },
            startDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
            endDate: { type: "STRING", description: "Optional YYYY-MM-DD" },
          },
        },
      },
      {
        name: "count_documents",
        description:
          "Count exact records in a collection ('users', 'companies', 'targets', 'tasks', 'leads').",
        parameters: {
          type: "OBJECT",
          properties: {
            collection: { type: "STRING" },
            role: { type: "STRING" },
            department: { type: "STRING" },
            status: { type: "STRING" },
            isBlocked: { type: "BOOLEAN" },
            employeeName: { type: "STRING" },
            companyName: { type: "STRING" },
            startDate: { type: "STRING" },
            endDate: { type: "STRING" },
          },
          required: ["collection"],
        },
      },
      {
        name: "query_database",
        description:
          "Search and inspect specific records (max 50) in 'users', 'companies', 'targets', 'tasks', or 'leads'.",
        parameters: {
          type: "OBJECT",
          properties: {
            collection: { type: "STRING" },
            role: { type: "STRING" },
            department: { type: "STRING" },
            taskType: { type: "STRING" },
            employeeName: { type: "STRING" },
            companyName: { type: "STRING" },
            status: { type: "STRING" },
            isBlocked: { type: "BOOLEAN" },
            startDate: { type: "STRING" },
            endDate: { type: "STRING" },
            limit: { type: "INTEGER" },
          },
          required: ["collection"],
        },
      },
    ],
  },
];

async function runToolCall(functionCall) {
  const { name, args } = functionCall;
  if (name === "get_ga4_analytics") return executeGetGa4Analytics(args);
  if (name === "get_target_achievement") return executeGetTargetAchievement(args);
  if (name === "get_tracked_videos") return executeGetTrackedVideos(args);
  if (name === "get_department_comparison") return executeGetDepartmentComparison(args);
  if (name === "get_integration_status") return executeGetIntegrationStatus(args);
  if (name === "get_executive_briefing") return executeGetExecutiveBriefing(args);
  if (name === "get_monthly_comparison") return executeGetMonthlyComparison(args);
  if (name === "compare_people") return executeComparePeople(args);
  if (name === "get_performance_report") return executeGetPerformanceReport(args);
  if (name === "get_missed_and_pending_tasks") return executeGetMissedAndPendingTasks(args);
  if (name === "get_task_templates") return executeGetTaskTemplates(args);
  if (name === "get_notifications_summary") return executeGetNotificationsSummary(args);
  if (name === "get_brand_comparison") return executeGetBrandComparison(args);
  if (name === "get_people_directory") return executeGetPeopleDirectory(args);
  if (name === "get_social_engagement") return executeGetSocialEngagement(args);
  if (name === "get_paid_ads_report") return executeGetPaidAdsReport(args);
  if (name === "get_delegations_summary") return executeGetDelegationsSummary(args);
  if (name === "get_link_and_lead_funnel") return executeGetLinkAndLeadFunnel(args);
  if (name === "get_holidays_and_schedule") return executeGetHolidaysAndSchedule(args);
  if (name === "get_staff_performance") return executeGetStaffPerformance(args);
  if (name === "get_user_summary") return executeGetUserSummary(args);
  if (name === "get_task_summary") return executeGetTaskSummary(args);
  if (name === "get_brand_summary") return executeGetBrandSummary(args);
  if (name === "count_documents") return executeCountDocuments(args);
  if (name === "query_database") return executeQueryDatabase(args);
  return { error: `Function ${name} not found` };
}

// Core BI Chat Handler Function (supports multi-turn sequential tool calling)
export async function handleBiChat({ message, history = [], userId, sessionId = null, isTest = false }) {
  const systemPrompt = `You are the GoalX Business Intelligence Assistant.
Today's date is ${new Date().toISOString().split("T")[0]}.

CRITICAL DATA ACCURACY RULES:
1. NEVER GUESS OR COUNT LIST ITEMS: Always call the exact aggregation tools:
   - 'get_executive_briefing' for full/overall status, executive summaries, or CEO briefings (1 call covers everything!)
   - 'get_integration_status' for auditing GA4, YouTube, Instagram, Meta Ads & Google Ads connection health/errors
   - 'get_department_comparison' for comparing SMM, SEO, Content, Sales & Creative side-by-side
   - 'get_target_achievement' for assigned EmployeeTarget goals and statuses
   - 'get_ga4_analytics' for GA4 property status & connected Google accounts
   - 'get_tracked_videos' for tracked videos and claimed/unclaimed counts
   - 'get_monthly_comparison' for month-over-month comparisons (last 2–6 months)
   - 'compare_people' for comparing specific employees or interns side-by-side
   - 'get_performance_report' for generating structured performance reports with star ratings
   - 'get_brand_comparison' for side-by-side comparison of all brands across tasks, staff, GA4, IG & Meta Ads
   - 'get_missed_and_pending_tasks' for listing specific missed vs pending tasks
   - 'get_task_templates' for configured task templates and dailyExpiry rules
   - 'get_notifications_summary' for unread alerts, API errors & recent notifications
   - 'get_people_directory' for listing active/blocked employees, active/blocked interns, managers, departments & assigned brands
   - 'get_staff_performance' for ranking or comparing employees or interns
   - 'get_user_summary' for employee/intern/manager headcounts
   - 'get_task_summary' for task counts (completed, missed, today, upcoming, completionRate) across brands, departments, employees, or interns
   - 'get_brand_summary' for brand-level overview performance
   - 'get_social_engagement' for Instagram posts, likes, comments, engagement rate, top posts, YouTube & GA4 status
   - 'get_paid_ads_report' for Meta Ads & Google Ads spend, clicks, CTR, CPC, conversions, ROAS, and top campaigns
   - 'get_delegations_summary' for employee-to-intern automated delegation rules
   - 'get_link_and_lead_funnel' for tracked links, click sources, leads, stages, conversion rate & deal value
   - 'get_holidays_and_schedule' for holidays, 2nd Saturday, Sundays & working days
   - 'count_documents' or 'query_database' for specific record lookups
2. MUTUALLY EXCLUSIVE TASK BUCKETS: In GoalX, Total Tasks = Completed + Missed + Today + Upcoming. Never double-count.
3. DISTINGUISH ROLES: Clearly separate Employee, Intern, and Manager counts, and Active vs Blocked status.
4. REPORT TOTAL VS DISPLAYED: When listing records and 'hasMore' is true, explicitly state "Showing X of Y total matching records".
5. NO FABRICATION: If a brand's Meta Ads or Google Ads is not configured, state clearly that it is not yet configured in Brand Ads Integrations. Never invent metrics.
6. FORMATTING: Use clean markdown tables or bullet points. Never expose raw MongoDB ObjectIDs.`;

  const geminiApiKey = process.env.GEMINI_API_KEY;
  if (!geminiApiKey) {
    throw new Error("Gemini API key is missing");
  }

  const formattedHistory = (history || []).map((msg) => ({
    role: msg.role === "user" ? "user" : "model",
    parts: [{ text: msg.text }],
  }));
  formattedHistory.push({ role: "user", parts: [{ text: message }] });

  const modelEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${geminiApiKey}`;
  let aiMessageText = "";

  // Allow up to 5 tool-call rounds for multi-metric questions
  for (let round = 0; round < 5; round++) {
    const response = await axios.post(
      modelEndpoint,
      {
        system_instruction: { parts: { text: systemPrompt } },
        contents: formattedHistory,
        tools,
        generationConfig: { temperature: 0.1 },
      },
      { headers: { "Content-Type": "application/json" } },
    );

    const candidate = response.data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);

    if (fnCalls.length === 0) {
      aiMessageText = parts
        .filter((p) => p.text)
        .map((p) => p.text)
        .join("\n");
      break;
    }

    formattedHistory.push(candidate.content);
    const responseParts = [];
    for (const part of fnCalls) {
      const startTime = Date.now();
      const result = await runToolCall(part.functionCall);
      console.log(
        `[BI Tool Call] ${part.functionCall.name} executed in ${Date.now() - startTime}ms`,
        { params: part.functionCall.args },
      );
      responseParts.push({
        functionResponse: {
          name: part.functionCall.name,
          response: { result },
        },
      });
    }
    formattedHistory.push({ role: "user", parts: responseParts });
  }

  // Fallback synthesis turn: if all tool rounds were used without a final text reply,
  // force Gemini to summarize the gathered tool results with tool calling disabled.
  if (!aiMessageText) {
    formattedHistory.push({
      role: "user",
      parts: [{ text: "Please provide the final clear summary based on the data already retrieved above." }],
    });
    const finalRes = await axios.post(
      modelEndpoint,
      {
        system_instruction: { parts: { text: systemPrompt } },
        contents: formattedHistory,
        tools,
        toolConfig: { functionCallingConfig: { mode: "NONE" } },
        generationConfig: { temperature: 0.1 },
      },
      { headers: { "Content-Type": "application/json" } },
    );
    const finalParts = finalRes.data?.candidates?.[0]?.content?.parts || [];
    aiMessageText = finalParts
      .filter((p) => p.text)
      .map((p) => p.text)
      .join("\n");
  }

  if (!aiMessageText) {
    throw new Error("No response generated from Gemini API");
  }

  if (isTest || !userId) {
    return { reply: aiMessageText, sessionId: null };
  }

  let chatSession;
  if (sessionId) {
    chatSession = await BIChatSession.findOne({ _id: sessionId, userId });
  }

  if (!chatSession) {
    const title = message.substring(0, 30) + (message.length > 30 ? "..." : "");
    chatSession = new BIChatSession({
      userId,
      title,
      messages: [
        ...(history || []).map((msg) => ({ role: msg.role, text: msg.text })),
        { role: "user", text: message },
        { role: "model", text: aiMessageText },
      ],
    });
    await chatSession.save();
  } else {
    chatSession.messages.push({ role: "user", text: message });
    chatSession.messages.push({ role: "model", text: aiMessageText });
    await chatSession.save();
  }

  return { reply: aiMessageText, sessionId: chatSession._id };
}

// 3b. Append a message (e.g., from Live Voice) to a chat session, creating one if needed
router.post("/sessions/append", async (req, res) => {
  try {
    const { sessionId, role, text } = req.body || {};
    if (!role || !["user", "model"].includes(role) || !text || !String(text).trim()) {
      return res.status(400).json({ error: "Valid role ('user' or 'model') and text are required" });
    }
    const cleanText = String(text).trim();

    let session = null;
    if (sessionId) {
      session = await BIChatSession.findOne({ _id: sessionId, userId: req.user._id });
    }

    if (!session) {
      const title =
        role === "user"
          ? cleanText.substring(0, 32) + (cleanText.length > 32 ? "..." : "")
          : "Live Voice Analysis";
      session = new BIChatSession({
        userId: req.user._id,
        title,
        messages: [{ role, text: cleanText }],
      });
    } else {
      session.messages.push({ role, text: cleanText });
    }

    await session.save();
    res.json({ success: true, sessionId: session._id, title: session.title });
  } catch (error) {
    console.error("Error appending voice message to session:", error);
    res.status(500).json({ error: "Failed to save chat history" });
  }
});

// 4. Chat with BI Assistant
router.post("/chat", async (req, res) => {
  try {
    const { message, history, sessionId } = req.body;
    const result = await handleBiChat({
      message,
      history,
      sessionId,
      userId: req.user._id,
    });
    res.json(result);
  } catch (error) {
    console.error("Error in BI Chat:", error.response?.data || error.message);
    const detail =
      error.response?.data?.error?.message || error.message || "Internal server error";
    res.status(500).json({ error: detail });
  }
});

// 5. Trigger or Preview Monthly Performance Reports
router.post("/send-monthly-reports", async (req, res) => {
  try {
    const { referenceDate, previewOnly, targetUserId, sendToEmail } = req.body;
    if (req.user.role !== "manager" && req.user.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Forbidden. Manager or admin access required.",
      });
    }
    const reportSummary = await sendMonthlyPerformanceReports({
      referenceDate: referenceDate ? new Date(referenceDate) : new Date(),
      previewOnly: Boolean(previewOnly),
      targetUserId: targetUserId || null,
      sendToEmail: sendToEmail || null,
    });
    res.json({ success: true, data: reportSummary });
  } catch (error) {
    console.error("Error sending monthly reports:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 6. Preview single user HTML report in browser
router.get("/monthly-report-preview/:userId", async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).send("User not found");

    const { startDate, endDate, monthLabel } = getPreviousMonthDateRange(
      req.query.date ? new Date(req.query.date) : new Date(),
    );
    const performanceData = await compileUserMonthlyPerformance(
      user,
      startDate,
      endDate,
      monthLabel,
    );
    if (!performanceData) {
      return res.status(400).send("User is blocked or has no report data available.");
    }
    const html = generateMonthlyReportHTML(performanceData);
    res.setHeader("Content-Type", "text/html");
    res.send(html);
  } catch (error) {
    console.error("Error rendering preview:", error);
    res.status(500).send(`Error rendering report preview: ${error.message}`);
  }
});

// 7. Mint an ephemeral token for Gemini Live Voice BI Analyst (keeps GEMINI_API_KEY server-side)
router.post("/live-token", async (req, res) => {
  try {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (!geminiApiKey) {
      return res.status(500).json({ error: "Gemini API key is missing on server" });
    }

    const model = process.env.GEMINI_LIVE_MODEL || "gemini-live-1";
    const now = Date.now();
    const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();

    const tokenRes = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/auth_tokens?key=${geminiApiKey}`,
      {
        uses: 1,
        expireTime,
        newSessionExpireTime,
      },
      { headers: { "Content-Type": "application/json" }, timeout: 15000 },
    );

    const token = tokenRes.data?.name;
    if (!token) {
      return res.status(500).json({ error: "Failed to mint ephemeral Live API token" });
    }

    const voiceSystemPrompt = `You are the GoalX Voice Business Intelligence Analyst.
Today's date is ${new Date().toISOString().split("T")[0]}.
Keep spoken answers concise, crisp, and natural (2-4 sentences unless asked for detail).
ALWAYS call the exact GoalX tools before quoting numbers — never guess or fabricate metrics.
In GoalX: Total Tasks = Completed + Missed + Today + Upcoming. Separate active vs blocked staff clearly.`;

    res.json({
      success: true,
      token,
      model,
      systemPrompt: voiceSystemPrompt,
      tools,
    });
  } catch (error) {
    const detail = error.response?.data?.error?.message || error.message || "Failed to create live voice token";
    console.error("Error minting Gemini Live token:", detail);
    res.status(500).json({ error: detail });
  }
});

// 8. Execute a single BI tool call (used by Gemini Live Voice sessions)
router.post("/tool", async (req, res) => {
  try {
    const { name, args } = req.body || {};
    if (!name || typeof name !== "string") {
      return res.status(400).json({ error: "Tool name is required" });
    }
    const startTime = Date.now();
    const result = await runToolCall({ name, args: args || {} });
    console.log(`[BI Live Tool] ${name} executed in ${Date.now() - startTime}ms`, { args });
    res.json({ success: true, result });
  } catch (error) {
    console.error("Error executing BI live tool:", error.message);
    res.status(500).json({ error: error.message || "Tool execution failed" });
  }
});

export default router;
