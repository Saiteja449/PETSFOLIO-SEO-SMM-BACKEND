import User from "../models/User.js";
import Company from "../models/Company.js";
import Task from "../models/Task.js";
import EmployeeTarget from "../models/EmployeeTarget.js";
import TrackedLink from "../models/TrackedLink.js";
import LinkClick from "../models/LinkClick.js";
import Lead from "../models/Lead.js";
import GoogleAccount from "../models/GoogleAccount.js";
import GaProperty from "../models/GaProperty.js";
import InstagramAccount from "../models/InstagramAccount.js";
import InstagramInsight from "../models/InstagramInsight.js";
import InstagramPost from "../models/InstagramPost.js";
import YoutubeAccount from "../models/YoutubeAccount.js";
import YoutubeInsight from "../models/YoutubeInsight.js";
import BrandAdConfig from "../models/BrandAdConfig.js";
import {
  buildCompanyMatchValues,
  isTaskCompleted,
  isTaskMissed,
  normalizeText,
  parseTaskDate,
  summarizeTasksExact,
} from "../utils/biTaskUtils.js";

// Helper to parse date range or default to current month
function parseDateRange(query) {
  const now = new Date();
  const start = query.startDate
    ? parseTaskDate(query.startDate) || new Date(now.getFullYear(), now.getMonth(), 1)
    : new Date(now.getFullYear(), now.getMonth(), 1);
  const end = query.endDate
    ? parseTaskDate(query.endDate) || new Date(now.getFullYear(), now.getMonth() + 1, 0)
    : new Date(now.getFullYear(), now.getMonth() + 1, 0);

  start.setHours(0, 0, 0, 0);
  end.setHours(23, 59, 59, 999);

  const durationMs = end.getTime() - start.getTime();
  const prevEnd = new Date(start.getTime() - 1);
  const prevStart = new Date(prevEnd.getTime() - durationMs);
  prevStart.setHours(0, 0, 0, 0);

  return { start, end, prevStart, prevEnd };
}

function calculateWorkingDays(startDate, endDate) {
  let count = 0;
  const cur = new Date(startDate);
  cur.setHours(0, 0, 0, 0);
  const finish = new Date(endDate);
  finish.setHours(23, 59, 59, 999);

  while (cur <= finish) {
    if (cur.getDay() !== 0) count++;
    cur.setDate(cur.getDate() + 1);
  }
  return count || 1;
}

function calcGrowth(current, previous) {
  if (!previous || previous === 0) {
    return current > 0 ? 100 : 0;
  }
  return Math.round(((current - previous) / previous) * 100);
}

// Resolve a brand filter (slug id, _id, or name) to regex matchers
async function buildCompanyFilter(companyId) {
  if (!companyId || companyId === "all") return null;
  const comp = await Company.findOne({
    $or: [
      { id: companyId },
      { id: new RegExp(`^${String(companyId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      { name: new RegExp(`^${String(companyId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
    ],
  }).lean();
  const regexes = comp
    ? buildCompanyMatchValues(comp)
    : [new RegExp(`^${String(companyId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")];
  return { $in: regexes };
}

// Match tasks whose effective dueDate (or createdAt when dueDate is absent) falls inside [start, end],
// excluding archived tasks to match Manager/Brand/Employee/Intern Overviews exactly.
function buildTaskPeriodQuery(baseMatch, start, end) {
  return {
    ...baseMatch,
    isArchived: { $ne: true },
    $or: [
      { dueDate: { $gte: start, $lte: end } },
      { dueDate: null, createdAt: { $gte: start, $lte: end } },
      { dueDate: { $exists: false }, createdAt: { $gte: start, $lte: end } },
    ],
  };
}

// 1. Unified BI Dashboard Overview
export async function getBiOverview(req, res) {
  try {
    const { start, end, prevStart, prevEnd } = parseDateRange(req.query);
    const { companyId, department } = req.query;

    const taskMatch = {};
    const companyFilter = await buildCompanyFilter(companyId);
    if (companyFilter) taskMatch.companyId = companyFilter;
    if (department && department !== "all") {
      taskMatch.department = new RegExp(`^${department}$`, "i");
    }

    // 1. Headcount metrics
    const users = await User.find({})
      .select("name role department isBlocked assignedCompanies")
      .lean();
    const totalEmployees = users.filter((u) => u.role === "employee").length;
    const activeEmployees = users.filter((u) => u.role === "employee" && !u.isBlocked).length;
    const totalInterns = users.filter((u) => u.role === "intern").length;
    const activeInterns = users.filter((u) => u.role === "intern" && !u.isBlocked).length;
    const totalManagers = users.filter((u) => u.role === "manager").length;

    // 2. Current & previous period tasks (strictly scoped by dueDate, excluding archived)
    const currentTasks = await Task.find(buildTaskPeriodQuery(taskMatch, start, end)).lean();
    const prevTasks = await Task.find(buildTaskPeriodQuery(taskMatch, prevStart, prevEnd)).lean();

    const currentStats = summarizeTasksExact(currentTasks);
    const prevStats = summarizeTasksExact(prevTasks);

    const growth = {
      totalTasksGrowth: calcGrowth(currentStats.total, prevStats.total),
      completedGrowth: calcGrowth(currentStats.completed, prevStats.completed),
      completionRateDiff: currentStats.completionRate - prevStats.completionRate,
      overdueGrowth: calcGrowth(currentStats.missed, prevStats.missed),
    };

    // 3. Department Performance Breakdown
    const departments = ["SMM", "SEO", "Content", "Sales", "Creative"];
    const departmentBreakdown = departments.map((dept) => {
      const deptTasks = currentTasks.filter(
        (t) => normalizeText(t.department) === normalizeText(dept),
      );
      return {
        department: dept,
        ...summarizeTasksExact(deptTasks),
      };
    });

    // 4. Daily Completion Trend
    const trendMap = {};
    const cursor = new Date(start);
    while (cursor <= end) {
      const y = cursor.getFullYear();
      const m = String(cursor.getMonth() + 1).padStart(2, "0");
      const d = String(cursor.getDate()).padStart(2, "0");
      const dateStr = `${y}-${m}-${d}`;
      trendMap[dateStr] = { date: dateStr, assigned: 0, completed: 0, overdue: 0 };
      cursor.setDate(cursor.getDate() + 1);
    }

    currentTasks.forEach((t) => {
      const d = parseTaskDate(t.dueDate || t.date || t.createdAt);
      if (!d) return;
      const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      if (trendMap[dateStr]) {
        trendMap[dateStr].assigned++;
        if (isTaskCompleted(t)) {
          trendMap[dateStr].completed++;
        } else if (isTaskMissed(t)) {
          trendMap[dateStr].overdue++;
        }
      }
    });

    const dailyTrend = Object.values(trendMap);

    // 5. Working days & Avg Productivity
    const workingDays = calculateWorkingDays(start, end);
    const avgProductivity =
      currentStats.completed > 0 && activeEmployees > 0
        ? (currentStats.completed / (activeEmployees * workingDays)).toFixed(1)
        : "0.0";

    // 6. Links & Leads Marketing Summary
    const linkMatch = companyFilter ? { companyId: companyFilter, isActive: true } : { isActive: true };
    const totalLinks = await TrackedLink.countDocuments(linkMatch);
    const activeLinkIds = (await TrackedLink.find(linkMatch).select("_id").lean()).map((l) => l._id);
    const totalClicks = await LinkClick.countDocuments({
      linkId: { $in: activeLinkIds },
      createdAt: { $gte: start, $lte: end },
    });

    const leadMatch = { createdAt: { $gte: start, $lte: end } };
    if (companyFilter) leadMatch.companyId = companyFilter;

    const totalLeads = await Lead.countDocuments(leadMatch);
    const convertedLeads = await Lead.countDocuments({ ...leadMatch, status: "converted" });
    const leadConversionRate = totalLeads > 0 ? Math.round((convertedLeads / totalLeads) * 100) : 0;

    res.json({
      success: true,
      data: {
        dateRange: {
          start: start.toISOString().split("T")[0],
          end: end.toISOString().split("T")[0],
          workingDays,
        },
        headcount: {
          totalEmployees,
          activeEmployees,
          totalInterns,
          activeInterns,
          totalManagers,
          totalRegistered: users.length,
        },
        taskOverview: {
          current: currentStats,
          previous: prevStats,
          growth,
        },
        avgProductivity: {
          tasksPerEmployeePerDay: parseFloat(avgProductivity),
          totalCompleted: currentStats.completed,
          activeStaffCount: activeEmployees + activeInterns,
        },
        marketingSummary: {
          totalLinks,
          totalClicks,
          totalLeads,
          convertedLeads,
          leadConversionRate,
        },
        departmentBreakdown,
        dailyTrend,
      },
    });
  } catch (err) {
    console.error("Error in getBiOverview:", err);
    res.status(500).json({ success: false, error: err.message });
  }
}

// 2. Employee & Intern Productivity Leaderboard & Comparisons
export async function getBiProductivity(req, res) {
  try {
    const { start, end } = parseDateRange(req.query);
    const { companyId, department, role } = req.query;

    const userMatch = {};
    if (role && role !== "all") {
      userMatch.role = role.toLowerCase();
    } else {
      userMatch.role = { $in: ["employee", "intern"] };
    }
    if (department && department !== "all") {
      userMatch.department = { $in: [new RegExp(`^${department}$`, "i")] };
    }

    const users = await User.find(userMatch)
      .select("name email role department isBlocked assignedCompanies")
      .lean();

    const taskMatch = {};
    const companyFilter = await buildCompanyFilter(companyId);
    if (companyFilter) taskMatch.companyId = companyFilter;
    if (department && department !== "all") {
      taskMatch.department = new RegExp(`^${department}$`, "i");
    }

    const allTasks = await Task.find(buildTaskPeriodQuery(taskMatch, start, end)).lean();

    const targetMatch = {};
    if (companyFilter) targetMatch.companyId = companyFilter;
    if (department && department !== "all") {
      targetMatch.targetType = new RegExp(`^${department}$`, "i");
    }
    const allTargets = await EmployeeTarget.find(targetMatch).lean();
    const workingDays = calculateWorkingDays(start, end);

    const userMetrics = users.map((user) => {
      const userIdStr = user._id.toString();
      const userEmailNorm = normalizeText(user.email);

      let myTasks = [];
      let dailyCount = 0;
      let weeklyCount = 0;
      let monthlyCount = 0;
      let onTimeCount = 0;
      let delayedCount = 0;

      if (user.role === "employee") {
        myTasks = allTasks.filter(
          (t) =>
            normalizeText(t.employeeId) === normalizeText(userIdStr) ||
            normalizeText(t.assignedTo) === userEmailNorm,
        );
        myTasks.forEach((t) => {
          if (t.frequency === "Daily") dailyCount++;
          if (t.frequency === "Weekly") weeklyCount++;
          if (t.frequency === "Monthly") monthlyCount++;
          if (isTaskCompleted(t)) {
            const due = parseTaskDate(t.dueDate || t.date);
            const updated = parseTaskDate(t.updatedAt);
            if (due && updated && updated > due) delayedCount++;
            else onTimeCount++;
          }
        });
      } else {
        // Interns: collect tasks where intern has a delegated subtask
        allTasks.forEach((t) => {
          const mySub = (t.subTasks || []).find(
            (st) => normalizeText(st.assignedToInternId) === normalizeText(userIdStr),
          );
          if (mySub) {
            myTasks.push({
              ...t,
              status: mySub.status,
              targetQuantity: mySub.targetQuantity || t.targetQuantity,
              completedQuantity: mySub.completedQuantity || 0,
            });
            if (t.frequency === "Daily") dailyCount++;
            if (t.frequency === "Weekly") weeklyCount++;
            if (t.frequency === "Monthly") monthlyCount++;
            if (isTaskCompleted(t, userIdStr)) onTimeCount++;
          }
        });
      }

      const taskStats = summarizeTasksExact(myTasks, new Date(), user.role === "intern" ? userIdStr : null);

      const userTargets = allTargets.filter(
        (tg) => tg.employeeId?.toString() === userIdStr,
      );
      let targetGoal = 0;
      let achievedTarget = 0;

      userTargets.forEach((tg) => {
        const goal =
          tg.monthlyTarget ||
          (tg.targetGoal
            ? parseInt(tg.targetGoal, 10) * (tg.frequency === "Daily" ? workingDays : 1)
            : 0);
        targetGoal += goal;
        achievedTarget += tg.currentValue || 0;
      });

      const targetAchievementRate =
        targetGoal > 0
          ? Math.min(Math.round((achievedTarget / targetGoal) * 100), 100)
          : taskStats.completionRate;

      const onTimeRate =
        taskStats.completed > 0 ? (onTimeCount / taskStats.completed) * 100 : 0;
      const performanceScore = Math.min(
        Math.round(taskStats.completionRate * 0.6 + targetAchievementRate * 0.3 + onTimeRate * 0.1),
        100,
      );

      let efficiencyRating = "Medium";
      if (performanceScore >= 80) efficiencyRating = "High";
      else if (performanceScore < 50) efficiencyRating = "Needs Attention";

      return {
        id: userIdStr,
        name: user.name,
        email: user.email,
        role: user.role,
        department: user.department || [],
        isBlocked: user.isBlocked,
        assignedTasks: taskStats.total,
        completedTasks: taskStats.completed,
        todayTasks: taskStats.today,
        upcomingTasks: taskStats.upcoming,
        pendingTasks: taskStats.pending,
        overdueTasks: taskStats.missed,
        frequencyBreakdown: {
          daily: dailyCount,
          weekly: weeklyCount,
          monthly: monthlyCount,
        },
        onTimeCount,
        delayedCount,
        completionRate: taskStats.completionRate,
        targetGoal,
        achievedTarget,
        targetAchievementRate,
        performanceScore,
        efficiencyRating,
      };
    });

    const leaderboard = [...userMetrics].sort(
      (a, b) => b.performanceScore - a.performanceScore,
    );
    const underperforming = userMetrics.filter(
      (u) => u.performanceScore < 55 || u.overdueTasks > 5,
    );

    res.json({
      success: true,
      data: {
        totalEvaluated: userMetrics.length,
        leaderboard,
        underperforming,
        topPerformers: leaderboard.slice(0, 5),
      },
    });
  } catch (err) {
    console.error("Error in getBiProductivity:", err);
    res.status(500).json({ success: false, error: err.message });
  }
}

// 3. Automated AI Improvement Suggestions based on live data
export async function getBiSuggestions(req, res) {
  try {
    const { start, end } = parseDateRange(req.query);
    const allTasks = await Task.find(buildTaskPeriodQuery({}, start, end)).lean();

    const suggestions = [];
    const missedTasks = allTasks.filter((t) => isTaskMissed(t));
    if (missedTasks.length > 5) {
      const missedByDept = {};
      missedTasks.forEach((t) => {
        const d = t.department || "Other";
        missedByDept[d] = (missedByDept[d] || 0) + 1;
      });
      const topMissedDept = Object.entries(missedByDept).sort((a, b) => b[1] - a[1])[0];

      suggestions.push({
        id: "overdue_warning",
        category: "Productivity",
        severity: "warning",
        title: `${missedTasks.length} Tasks Currently Missed`,
        description: `The ${topMissedDept ? topMissedDept[0] : ""} department has the highest volume of missed expiring tasks (${topMissedDept ? topMissedDept[1] : 0} missed).`,
        recommendation:
          "Re-evaluate daily workload allocation and delegate routine items to active interns to prevent backlogs.",
      });
    }

    const departments = ["SMM", "SEO", "Content", "Sales", "Creative"];
    const deptRates = departments
      .map((d) => {
        const tasks = allTasks.filter((t) => normalizeText(t.department) === normalizeText(d));
        const stats = summarizeTasksExact(tasks);
        return { dept: d, rate: stats.completionRate, count: stats.total };
      })
      .filter((item) => item.count > 0);

    const lowestDept = deptRates.sort((a, b) => a.rate - b.rate)[0];
    if (lowestDept && lowestDept.rate < 60) {
      suggestions.push({
        id: "dept_gap",
        category: "Department Performance",
        severity: "urgent",
        title: `${lowestDept.dept} Completion Rate Below Target (${lowestDept.rate}%)`,
        description: `Only ${lowestDept.rate}% of tasks in ${lowestDept.dept} have been completed in the selected period.`,
        recommendation: `Conduct an alignment review with the ${lowestDept.dept} team lead to clear blockers and set daily checkpoints.`,
      });
    }

    const totalDone = allTasks.filter((t) => isTaskCompleted(t)).length;
    if (totalDone > 10) {
      suggestions.push({
        id: "positive_momentum",
        category: "Business Growth",
        severity: "info",
        title: "Solid Task Execution Velocity",
        description: `${totalDone} deliverables completed successfully across all brands in the selected timeframe.`,
        recommendation:
          "Maintain automated splitting workflows to ensure interns continue executing routine deliverables smoothly.",
      });
    }

    res.json({
      success: true,
      data: {
        totalSuggestions: suggestions.length,
        suggestions,
      },
    });
  } catch (err) {
    console.error("Error in getBiSuggestions:", err);
    res.status(500).json({ success: false, error: err.message });
  }
}

// 4. Unified SEO, SMM & Brand-Wise Paid Ads Marketing Analytics (Real Data Only — NO fake estimates!)
export async function getBiMarketing(req, res) {
  try {
    const { start, end } = parseDateRange(req.query);
    const { companyId } = req.query;

    const isSpecificBrand = Boolean(companyId && companyId !== "all");
    const companyFilter = await buildCompanyFilter(companyId);

    // A. Real Task Deliverables in Period for SMM & SEO
    const taskMatch = {};
    if (companyFilter) taskMatch.companyId = companyFilter;
    const tasks = await Task.find(buildTaskPeriodQuery(taskMatch, start, end)).lean();
    const seoTasks = tasks.filter((t) => normalizeText(t.department) === "seo");
    const smmTasks = tasks.filter((t) => normalizeText(t.department) === "smm");

    const seoDeliverablesCompleted = seoTasks.filter((t) => isTaskCompleted(t)).length;
    const smmDeliverablesCompleted = smmTasks.filter((t) => isTaskCompleted(t)).length;

    // B. Connected Accounts (aggregate ALL brands when "All Brands" is selected)
    const acctQuery = companyFilter ? { companyId: companyFilter } : {};
    const companyListQuery = { active: { $ne: false } };
    if (isSpecificBrand) {
      companyListQuery.$or = [
        { id: companyId },
        { id: new RegExp(`^${String(companyId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        { name: new RegExp(`^${String(companyId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      ];
    }

    const [
      companiesList,
      googleAccounts,
      gaProperties,
      instagramAccounts,
      youtubeAccounts,
      adConfigs,
    ] = await Promise.all([
      Company.find(companyListQuery).lean(),
      GoogleAccount.find(acctQuery).lean(),
      GaProperty.find(acctQuery).lean(),
      InstagramAccount.find(acctQuery).lean(),
      YoutubeAccount.find(acctQuery).lean(),
      BrandAdConfig.find(isSpecificBrand ? { companyId } : {}).lean(),
    ]);

    const googleAccount = googleAccounts[0] || null;
    const gaProperty = gaProperties[0] || null;

    // C. Real Instagram Insights & Posts across ALL matching accounts
    const igAccountIds = instagramAccounts.map((a) => a._id);
    const [allIgInsights, allIgPosts] =
      igAccountIds.length > 0
        ? await Promise.all([
            InstagramInsight.find({
              accountId: { $in: igAccountIds },
              date: { $gte: start, $lte: end },
            }).lean(),
            InstagramPost.find({
              accountId: { $in: igAccountIds },
              timestamp: { $gte: start, $lte: end },
            }).lean(),
          ])
        : [[], []];

    let igReach = 0;
    let igImpressions = 0;
    let igLikes = 0;
    let igComments = 0;
    let igPostsCount = allIgPosts.length;
    let igReelsCount = 0;

    allIgInsights.forEach((item) => {
      igReach += item.reach || 0;
      igImpressions += item.impressions || 0;
    });
    allIgPosts.forEach((post) => {
      igLikes += post.likes || 0;
      igComments += post.comments || 0;
      if (post.mediaType === "VIDEO") igReelsCount++;
    });

    // D. Real YouTube Insights across ALL matching accounts
    const ytAccountIds = youtubeAccounts.map((a) => a._id);
    const allYtInsights =
      ytAccountIds.length > 0
        ? await YoutubeInsight.find({
            accountId: { $in: ytAccountIds },
            date: { $gte: start, $lte: end },
          }).lean()
        : [];

    let ytViews = 0;
    let ytSubs = 0;
    let ytWatchTime = 0;

    allYtInsights.forEach((item) => {
      ytViews += item.views || 0;
      ytSubs += item.subscribersGained || 0;
      ytWatchTime += item.watchTimeHours || 0;
    });

    // E. Brand-Wise Meta Ads & Google Ads (real synced snapshots only)
    const aggregateAds = (platformKey, snapshotKey) => {
      const configuredDocs = adConfigs.filter(
        (c) =>
          c[platformKey]?.enabled &&
          (c[platformKey]?.adAccountId || c[platformKey]?.customerId),
      );
      let spend = 0;
      let impressions = 0;
      let clicks = 0;
      let conversions = 0;
      let reach = 0;
      let lastSyncedAt = null;
      const campaigns = [];

      configuredDocs.forEach((c) => {
        const snap = c[snapshotKey];
        if (!snap || !snap.syncedAt) return;
        spend += snap.spend || 0;
        impressions += snap.impressions || 0;
        clicks += snap.clicks || 0;
        conversions += snap.conversions || 0;
        reach += snap.reach || 0;
        if (!lastSyncedAt || new Date(snap.syncedAt) > new Date(lastSyncedAt)) {
          lastSyncedAt = snap.syncedAt;
        }
        (snap.campaigns || []).forEach((camp) => {
          campaigns.push({ companyId: c.companyId, ...camp });
        });
      });

      const ctr = impressions > 0 ? +((clicks / impressions) * 100).toFixed(2) : 0;
      const cpc = clicks > 0 ? +(spend / clicks).toFixed(2) : 0;
      const costPerConversion = conversions > 0 ? +(spend / conversions).toFixed(2) : 0;

      return {
        configured: configuredDocs.length > 0,
        configuredBrandsCount: configuredDocs.length,
        spend: +spend.toFixed(2),
        impressions,
        clicks,
        reach,
        ctr,
        cpc,
        conversions: +conversions.toFixed(2),
        costPerConversion,
        lastSyncedAt,
        campaigns: campaigns.slice(0, 20),
      };
    };

    const metaAdsSummary = aggregateAds("metaAds", "metaAdsSnapshot");
    const googleAdsSummary = aggregateAds("googleAds", "googleAdsSnapshot");

    // F. Real Tracked Links & Leads Attribution
    const linkMatch = companyFilter ? { companyId: companyFilter, isActive: true } : { isActive: true };
    const links = await TrackedLink.find(linkMatch).lean();
    const linkIds = links.map((l) => l._id);

    const clicks = await LinkClick.find({
      linkId: { $in: linkIds },
      createdAt: { $gte: start, $lte: end },
    }).lean();

    const leadMatch = { createdAt: { $gte: start, $lte: end } };
    if (companyFilter) leadMatch.companyId = companyFilter;
    const leads = await Lead.find(leadMatch).lean();

    const channels = [
      "Instagram",
      "YouTube",
      "Facebook",
      "Meta Ads",
      "Google Ads",
      "WhatsApp",
      "Website",
      "SEO",
    ];
    const channelMatrix = channels.map((ch) => {
      const chKey = ch.toLowerCase();
      const chClicks =
        ch === "Meta Ads"
          ? metaAdsSummary.clicks
          : ch === "Google Ads"
            ? googleAdsSummary.clicks
            : clicks.filter((c) => normalizeText(c.platform) === chKey).length;
      const chLeads = leads.filter((l) => normalizeText(l.source) === chKey).length;
      const chConverted = leads.filter(
        (l) => normalizeText(l.source) === chKey && l.status === "converted",
      ).length;
      const conversionRate = chLeads > 0 ? Math.round((chConverted / chLeads) * 100) : 0;

      let reachOrOutput = 0;
      if (ch === "Instagram") reachOrOutput = igReach;
      else if (ch === "YouTube") reachOrOutput = ytViews;
      else if (ch === "Meta Ads") reachOrOutput = metaAdsSummary.impressions;
      else if (ch === "Google Ads") reachOrOutput = googleAdsSummary.impressions;
      else if (ch === "SEO") reachOrOutput = seoDeliverablesCompleted;

      return {
        channel: ch,
        reachOrOutput,
        clicks: chClicks,
        leads: chLeads,
        converted: chConverted,
        conversionRate,
      };
    });

    // G. Brand-Wise Breakdown (GA4, Instagram, YouTube, Meta Ads, Google Ads, Deliverables)
    const brandBreakdown = companiesList.map((comp) => {
      const keys = new Set(
        [comp.id, comp._id?.toString(), comp.name]
          .filter(Boolean)
          .map(normalizeText),
      );
      const matchCompany = (doc) => keys.has(normalizeText(doc?.companyId));

      const bGa = gaProperties.find(matchCompany);
      const bGoogle = googleAccounts.find(matchCompany);
      const bIgAcct = instagramAccounts.find(matchCompany);
      const bYtAcct = youtubeAccounts.find(matchCompany);
      const bAd = adConfigs.find(matchCompany);

      let bIgReach = 0;
      let bIgImpressions = 0;
      let bIgLikes = 0;
      let bIgComments = 0;
      let bIgPosts = 0;
      if (bIgAcct) {
        const acctIdStr = String(bIgAcct._id);
        allIgInsights
          .filter((i) => String(i.accountId) === acctIdStr)
          .forEach((i) => {
            bIgReach += i.reach || 0;
            bIgImpressions += i.impressions || 0;
          });
        const posts = allIgPosts.filter((p) => String(p.accountId) === acctIdStr);
        bIgPosts = posts.length;
        posts.forEach((p) => {
          bIgLikes += p.likes || 0;
          bIgComments += p.comments || 0;
        });
      }

      let bYtViews = 0;
      let bYtSubs = 0;
      let bYtLikes = 0;
      let bYtComments = 0;
      let bYtWatchTime = 0;
      if (bYtAcct) {
        const acctIdStr = String(bYtAcct._id);
        allYtInsights
          .filter((i) => String(i.accountId) === acctIdStr)
          .forEach((i) => {
            bYtViews += i.views || 0;
            bYtSubs += i.subscribersGained || 0;
            bYtLikes += i.likes || 0;
            bYtComments += i.comments || 0;
            bYtWatchTime += i.watchTimeHours || 0;
          });
      }

      const bIgEngagement = bIgLikes + bIgComments;
      const bYtEngagement = bYtLikes + bYtComments;
      const bTotalEngagement = bIgEngagement + bYtEngagement;
      const bEngagementRate =
        bIgReach > 0 ? +((bIgEngagement / bIgReach) * 100).toFixed(2) : 0;

      const bSeoTasks = seoTasks.filter(matchCompany);
      const bSmmTasks = smmTasks.filter(matchCompany);
      const metaSnap = bAd?.metaAdsSnapshot || {};
      const googleSnap = bAd?.googleAdsSnapshot || {};
      const metaConfigured = Boolean(bAd?.metaAds?.enabled && bAd?.metaAds?.adAccountId);
      const googleConfigured = Boolean(bAd?.googleAds?.enabled && bAd?.googleAds?.customerId);

      return {
        companyId: comp.id || String(comp._id),
        brandName: comp.name,
        gaConfigured: Boolean(bGa),
        googleConnected: Boolean(bGoogle),
        gaPropertyName: bGa?.propertyName || null,
        instagramConnected: Boolean(bIgAcct),
        igReach: bIgReach,
        igImpressions: bIgImpressions,
        igLikes: bIgLikes,
        igComments: bIgComments,
        igEngagement: bIgEngagement,
        igEngagementRate: bEngagementRate,
        igPosts: bIgPosts,
        youtubeConnected: Boolean(bYtAcct),
        ytViews: bYtViews,
        ytSubs: bYtSubs,
        ytLikes: bYtLikes,
        ytComments: bYtComments,
        ytEngagement: bYtEngagement,
        ytWatchTime: +bYtWatchTime.toFixed(1),
        totalEngagement: bTotalEngagement,
        metaAdsConfigured: metaConfigured,
        metaAdAccountId: bAd?.metaAds?.adAccountId || "",
        metaSpend: metaConfigured ? +(metaSnap.spend || 0).toFixed(2) : 0,
        metaImpressions: metaConfigured ? metaSnap.impressions || 0 : 0,
        metaClicks: metaConfigured ? metaSnap.clicks || 0 : 0,
        metaConversions: metaConfigured ? +(metaSnap.conversions || 0).toFixed(2) : 0,
        metaLastSyncStatus: bAd?.metaAds?.lastSyncStatus || "idle",
        metaLastSyncedAt: bAd?.metaAds?.lastSyncedAt || null,
        googleAdsConfigured: googleConfigured,
        googleSpend: googleConfigured ? +(googleSnap.spend || 0).toFixed(2) : 0,
        googleClicks: googleConfigured ? googleSnap.clicks || 0 : 0,
        googleConversions: googleConfigured ? +(googleSnap.conversions || 0).toFixed(2) : 0,
        seoDeliverablesCompleted: bSeoTasks.filter((t) => isTaskCompleted(t)).length,
        smmDeliverablesCompleted: bSmmTasks.filter((t) => isTaskCompleted(t)).length,
      };
    });

    res.json({
      success: true,
      data: {
        seo: {
          googleConnected: googleAccounts.length > 0,
          propertyConfigured: gaProperties.length > 0,
          configuredBrandsCount: gaProperties.length,
          propertyName: gaProperty?.propertyName || null,
          seoTasksAssigned: seoTasks.length,
          seoDeliverablesCompleted,
          websiteClicks: clicks.filter((c) => normalizeText(c.platform) === "website").length,
        },
        smm: {
          instagramConnected: instagramAccounts.length > 0,
          youtubeConnected: youtubeAccounts.length > 0,
          smmTasksAssigned: smmTasks.length,
          smmDeliverablesCompleted,
          totalReach: igReach,
          totalImpressions: igImpressions,
          totalEngagement: igLikes + igComments,
          instagram: {
            postsPublished: igPostsCount,
            reelsPublished: igReelsCount,
            likes: igLikes,
            comments: igComments,
            reach: igReach,
          },
          youtube: {
            views: ytViews,
            subscribersGained: ytSubs,
            watchTimeHours: ytWatchTime,
          },
        },
        ads: {
          metaAds: metaAdsSummary,
          googleAds: googleAdsSummary,
        },
        brandBreakdown,
        channelMatrix,
      },
    });
  } catch (err) {
    console.error("Error in getBiMarketing:", err);
    res.status(500).json({ success: false, error: err.message });
  }
}
