import express from "express";
import axios from "axios";
import User from "../models/User.js";
import Company from "../models/Company.js";
import Task from "../models/Task.js";
import EmployeeTarget from "../models/EmployeeTarget.js";
import Lead from "../models/Lead.js";
import TrackedLink from "../models/TrackedLink.js";
import LinkClick from "../models/LinkClick.js";
import BrandAdConfig from "../models/BrandAdConfig.js";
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

// --- Tools Declarations for Gemini Function Calling ---
const tools = [
  {
    functionDeclarations: [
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
   - 'get_user_summary' for employee/intern/manager headcounts
   - 'get_task_summary' for task counts (completed, missed, today, upcoming, completionRate) across brands, departments, employees, or interns
   - 'get_brand_summary' for brand-level performance, leads, clicks, and Meta/Google Ads status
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

  // Allow up to 3 tool-call rounds for multi-metric questions
  for (let round = 0; round < 3; round++) {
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

export default router;
