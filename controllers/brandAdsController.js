import axios from "axios";
import BrandAdConfig from "../models/BrandAdConfig.js";
import Company from "../models/Company.js";

const maskSecret = (val) => {
  if (!val) return "";
  const str = String(val);
  if (str.length <= 6) return "******";
  return `${"*".repeat(Math.min(12, str.length - 4))}${str.slice(-4)}`;
};

export const sanitizeAdConfig = (doc) => {
  if (!doc) return null;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const metaToken = obj.metaAds?.accessToken || "";
  const googleDevToken = obj.googleAds?.developerToken || "";
  const googleRefreshToken = obj.googleAds?.refreshToken || "";

  return {
    _id: obj._id,
    companyId: obj.companyId,
    metaAds: {
      enabled: Boolean(obj.metaAds?.enabled),
      adAccountId: obj.metaAds?.adAccountId || "",
      businessId: obj.metaAds?.businessId || "",
      pixelId: obj.metaAds?.pixelId || "",
      pageId: obj.metaAds?.pageId || "",
      instagramBusinessAccountId: obj.metaAds?.instagramBusinessAccountId || "",
      currency: obj.metaAds?.currency || "INR",
      hasAccessToken: Boolean(metaToken),
      accessTokenMasked: maskSecret(metaToken),
      lastSyncedAt: obj.metaAds?.lastSyncedAt || null,
      lastSyncStatus: obj.metaAds?.lastSyncStatus || "idle",
      lastSyncError: obj.metaAds?.lastSyncError || "",
    },
    googleAds: {
      enabled: Boolean(obj.googleAds?.enabled),
      customerId: obj.googleAds?.customerId || "",
      managerAccountId: obj.googleAds?.managerAccountId || "",
      conversionActionId: obj.googleAds?.conversionActionId || "",
      currency: obj.googleAds?.currency || "INR",
      hasDeveloperToken: Boolean(googleDevToken),
      developerTokenMasked: maskSecret(googleDevToken),
      hasRefreshToken: Boolean(googleRefreshToken),
      refreshTokenMasked: maskSecret(googleRefreshToken),
      lastSyncedAt: obj.googleAds?.lastSyncedAt || null,
      lastSyncStatus: obj.googleAds?.lastSyncStatus || "idle",
      lastSyncError: obj.googleAds?.lastSyncError || "",
    },
    metaAdsSnapshot: obj.metaAdsSnapshot || null,
    googleAdsSnapshot: obj.googleAdsSnapshot || null,
    updatedAt: obj.updatedAt || null,
  };
};

// GET /api/integrations/ads
export const listBrandAdConfigs = async (req, res) => {
  try {
    const configs = await BrandAdConfig.find({}).lean();
    res.json({
      success: true,
      data: configs.map(sanitizeAdConfig),
    });
  } catch (err) {
    console.error("Error listing brand ad configs:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/integrations/ads/:companyId
export const getBrandAdConfig = async (req, res) => {
  try {
    const { companyId } = req.params;
    const config = await BrandAdConfig.findOne({ companyId }).lean();
    if (!config) {
      return res.json({
        success: true,
        data: {
          companyId,
          metaAds: {
            enabled: false,
            adAccountId: "",
            businessId: "",
            pixelId: "",
            pageId: "",
            instagramBusinessAccountId: "",
            currency: "INR",
            hasAccessToken: false,
            accessTokenMasked: "",
            lastSyncedAt: null,
            lastSyncStatus: "idle",
            lastSyncError: "",
          },
          googleAds: {
            enabled: false,
            customerId: "",
            managerAccountId: "",
            conversionActionId: "",
            currency: "INR",
            hasDeveloperToken: false,
            developerTokenMasked: "",
            hasRefreshToken: false,
            refreshTokenMasked: "",
            lastSyncedAt: null,
            lastSyncStatus: "idle",
            lastSyncError: "",
          },
          metaAdsSnapshot: null,
          googleAdsSnapshot: null,
        },
      });
    }
    res.json({ success: true, data: sanitizeAdConfig(config) });
  } catch (err) {
    console.error("Error getting brand ad config:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/integrations/ads/:companyId
export const saveBrandAdConfig = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { metaAds = {}, googleAds = {} } = req.body || {};

    if (req.user?.role !== "manager" && req.user?.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Forbidden. Manager or admin access required.",
      });
    }

    const companyExists = await Company.findOne({ id: companyId }).lean();
    if (!companyExists) {
      return res.status(404).json({
        success: false,
        message: `Brand '${companyId}' not found.`,
      });
    }

    let doc = await BrandAdConfig.findOne({ companyId });
    if (!doc) {
      doc = new BrandAdConfig({ companyId });
    }

    if (metaAds && typeof metaAds === "object") {
      doc.metaAds.enabled =
        metaAds.enabled !== undefined ? Boolean(metaAds.enabled) : doc.metaAds.enabled;
      if (metaAds.adAccountId !== undefined)
        doc.metaAds.adAccountId = String(metaAds.adAccountId).trim();
      if (metaAds.businessId !== undefined)
        doc.metaAds.businessId = String(metaAds.businessId).trim();
      if (metaAds.pixelId !== undefined)
        doc.metaAds.pixelId = String(metaAds.pixelId).trim();
      if (metaAds.pageId !== undefined)
        doc.metaAds.pageId = String(metaAds.pageId).trim();
      if (metaAds.instagramBusinessAccountId !== undefined)
        doc.metaAds.instagramBusinessAccountId = String(
          metaAds.instagramBusinessAccountId,
        ).trim();
      if (metaAds.currency !== undefined)
        doc.metaAds.currency = String(metaAds.currency).trim() || "INR";
      // Only overwrite stored token when user explicitly provides a new non-empty value
      if (metaAds.accessToken && String(metaAds.accessToken).trim() !== "") {
        doc.metaAds.accessToken = String(metaAds.accessToken).trim();
      }
      if (metaAds.clearAccessToken === true) {
        doc.metaAds.accessToken = "";
      }
    }

    if (googleAds && typeof googleAds === "object") {
      doc.googleAds.enabled =
        googleAds.enabled !== undefined
          ? Boolean(googleAds.enabled)
          : doc.googleAds.enabled;
      if (googleAds.customerId !== undefined)
        doc.googleAds.customerId = String(googleAds.customerId).trim();
      if (googleAds.managerAccountId !== undefined)
        doc.googleAds.managerAccountId = String(googleAds.managerAccountId).trim();
      if (googleAds.conversionActionId !== undefined)
        doc.googleAds.conversionActionId = String(
          googleAds.conversionActionId,
        ).trim();
      if (googleAds.currency !== undefined)
        doc.googleAds.currency = String(googleAds.currency).trim() || "INR";
      if (
        googleAds.developerToken &&
        String(googleAds.developerToken).trim() !== ""
      ) {
        doc.googleAds.developerToken = String(googleAds.developerToken).trim();
      }
      if (googleAds.clearDeveloperToken === true) {
        doc.googleAds.developerToken = "";
      }
      if (
        googleAds.refreshToken &&
        String(googleAds.refreshToken).trim() !== ""
      ) {
        doc.googleAds.refreshToken = String(googleAds.refreshToken).trim();
      }
      if (googleAds.clearRefreshToken === true) {
        doc.googleAds.refreshToken = "";
      }
    }

    await doc.save();

    res.json({
      success: true,
      message: `Saved Meta & Google Ads configuration for ${companyExists.name}.`,
      data: sanitizeAdConfig(doc),
    });
  } catch (err) {
    console.error("Error saving brand ad config:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

const META_CONVERSION_TYPES = new Set([
  "purchase",
  "lead",
  "onsite_conversion.lead_grouped",
  "complete_registration",
  "onsite_conversion.messaging_conversation_started_7d",
  "onsite_conversion.total_messaging_connection",
  "messaging_first_reply",
]);

const extractMetaConversions = (actions = []) => {
  if (!Array.isArray(actions)) return 0;
  // Prefer direct purchase/lead/registration; fall back to messaging conversations
  const primary = actions
    .filter((a) =>
      ["purchase", "lead", "onsite_conversion.lead_grouped", "complete_registration"].includes(
        a.action_type,
      ),
    )
    .reduce((sum, a) => sum + parseFloat(a.value || 0), 0);
  if (primary > 0) return primary;

  // Messaging campaigns (avoid double-counting overlapping messaging action types)
  const msgStarted = actions.find(
    (a) => a.action_type === "onsite_conversion.messaging_conversation_started_7d",
  );
  if (msgStarted) return parseFloat(msgStarted.value || 0);

  return actions
    .filter((a) => META_CONVERSION_TYPES.has(a.action_type))
    .reduce((max, a) => Math.max(max, parseFloat(a.value || 0)), 0);
};

// Helper: Fetch Meta Ads Insights for one brand (supports multiple comma-separated Ad Account IDs)
async function syncMetaAdsForBrand(doc, startDate, endDate) {
  const rawAccountId = doc.metaAds?.adAccountId || "";
  const token = doc.metaAds?.accessToken || process.env.META_ADS_ACCESS_TOKEN || "";

  if (!doc.metaAds?.enabled || !rawAccountId) {
    return { skipped: true, reason: "Meta Ads not configured for this brand." };
  }
  if (!token) {
    doc.metaAds.lastSyncStatus = "error";
    doc.metaAds.lastSyncError = "Missing Meta Ads access token (configure per brand or set META_ADS_ACCESS_TOKEN).";
    doc.metaAds.lastSyncedAt = new Date();
    return { success: false, error: doc.metaAds.lastSyncError };
  }

  const accountIds = Array.from(
    new Set(
      rawAccountId
        .split(/[,\s]+/)
        .map((id) => id.trim())
        .filter(Boolean)
        .map((id) => (id.startsWith("act_") ? id : `act_${id}`)),
    ),
  );

  if (accountIds.length === 0) {
    return { skipped: true, reason: "No valid Meta Ad Account ID provided." };
  }

  try {
    const timeRange = JSON.stringify({ since: startDate, until: endDate });
    let totalSpend = 0;
    let totalImpressions = 0;
    let totalClicks = 0;
    let totalReach = 0;
    let totalConversions = 0;
    let weightedRoasSum = 0;
    let roasSpendSum = 0;
    const allCampaigns = [];
    const accountErrors = [];
    let successCount = 0;

    for (const normalizedActId of accountIds) {
      try {
        const summaryUrl = `https://graph.facebook.com/v21.0/${normalizedActId}/insights`;
        const [summaryRes, campaignsRes] = await Promise.all([
          axios.get(summaryUrl, {
            params: {
              access_token: token,
              time_range: timeRange,
              fields:
                "spend,impressions,clicks,reach,ctr,cpc,actions,action_values,purchase_roas",
            },
            timeout: 15000,
          }),
          axios.get(`https://graph.facebook.com/v21.0/${normalizedActId}/campaigns`, {
            params: {
              access_token: token,
              fields:
                `id,name,status,insights.time_range(${timeRange}){spend,impressions,clicks,ctr,cpc,actions,purchase_roas}`,
              limit: 25,
            },
            timeout: 15000,
          }),
        ]);

        const row = summaryRes.data?.data?.[0] || {};
        const spend = parseFloat(row.spend || 0);
        const impressions = parseInt(row.impressions || 0, 10);
        const clicks = parseInt(row.clicks || 0, 10);
        const reach = parseInt(row.reach || 0, 10);
        const conversions = extractMetaConversions(row.actions || []);
        const roasEntry = (row.purchase_roas || [])[0];
        const roas = roasEntry ? parseFloat(roasEntry.value || 0) : 0;

        totalSpend += spend;
        totalImpressions += impressions;
        totalClicks += clicks;
        totalReach += reach;
        totalConversions += conversions;
        if (roas > 0 && spend > 0) {
          weightedRoasSum += roas * spend;
          roasSpendSum += spend;
        }

        const campaigns = (campaignsRes.data?.data || []).map((c) => {
          const ins = c.insights?.data?.[0] || {};
          const cConv = extractMetaConversions(ins.actions || []);
          const cRoas = (ins.purchase_roas || [])[0];
          return {
            campaignId: c.id,
            name: accountIds.length > 1 ? `[${normalizedActId.replace("act_", "")}] ${c.name}` : c.name,
            status: c.status,
            spend: parseFloat(ins.spend || 0),
            impressions: parseInt(ins.impressions || 0, 10),
            clicks: parseInt(ins.clicks || 0, 10),
            ctr: parseFloat(ins.ctr || 0),
            cpc: parseFloat(ins.cpc || 0),
            conversions: cConv,
            roas: cRoas ? parseFloat(cRoas.value || 0) : 0,
          };
        });
        allCampaigns.push(...campaigns);
        successCount += 1;
      } catch (innerErr) {
        const msg =
          innerErr.response?.data?.error?.message ||
          innerErr.message ||
          "Meta Ads API error";
        accountErrors.push(`${normalizedActId}: ${msg}`);
      }
    }

    if (successCount === 0) {
      throw new Error(accountErrors.join(" | ") || "Failed to sync Meta Ads.");
    }

    const ctr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
    const cpc = totalClicks > 0 ? totalSpend / totalClicks : 0;
    const costPerConversion =
      totalConversions > 0 ? +(totalSpend / totalConversions).toFixed(2) : 0;
    const roas = roasSpendSum > 0 ? weightedRoasSum / roasSpendSum : 0;

    doc.metaAdsSnapshot = {
      startDate,
      endDate,
      spend: +totalSpend.toFixed(2),
      impressions: totalImpressions,
      clicks: totalClicks,
      reach: totalReach,
      ctr: +ctr.toFixed(2),
      cpc: +cpc.toFixed(2),
      conversions: +totalConversions.toFixed(2),
      costPerConversion,
      roas: +roas.toFixed(2),
      campaigns: allCampaigns.slice(0, 50),
      syncedAt: new Date(),
    };
    doc.metaAds.lastSyncedAt = new Date();
    doc.metaAds.lastSyncStatus = accountErrors.length > 0 ? "error" : "success";
    doc.metaAds.lastSyncError =
      accountErrors.length > 0
        ? `Partial sync (${successCount}/${accountIds.length}): ${accountErrors.join(" | ")}`
        : "";

    return {
      success: true,
      syncedAccounts: successCount,
      totalAccounts: accountIds.length,
      warnings: accountErrors,
      snapshot: doc.metaAdsSnapshot,
    };
  } catch (err) {
    const msg =
      err.response?.data?.error?.message || err.message || "Meta Ads API error";
    doc.metaAds.lastSyncedAt = new Date();
    doc.metaAds.lastSyncStatus = "error";
    doc.metaAds.lastSyncError = msg;
    return { success: false, error: msg };
  }
}

// Helper: Fetch Google Ads metrics for one brand using brand's stored Customer ID & credentials (or global fallback)
async function syncGoogleAdsForBrand(doc, startDate, endDate) {
  const customerId = String(doc.googleAds?.customerId || "").replace(/-/g, "");
  const managerAccountId = String(
    doc.googleAds?.managerAccountId || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || "",
  ).replace(/-/g, "");
  const developerToken =
    doc.googleAds?.developerToken || process.env.GOOGLE_ADS_DEVELOPER_TOKEN || "";
  const refreshToken =
    doc.googleAds?.refreshToken || process.env.GOOGLE_ADS_REFRESH_TOKEN || "";
  const clientId = process.env.GOOGLE_CLIENT_ID || "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";

  if (!doc.googleAds?.enabled || !customerId) {
    return { skipped: true, reason: "Google Ads not configured for this brand." };
  }
  if (!developerToken || !refreshToken || !clientId || !clientSecret) {
    doc.googleAds.lastSyncStatus = "error";
    doc.googleAds.lastSyncError =
      "Missing Google Ads credentials (developer token, refresh token, or OAuth client ID/secret).";
    doc.googleAds.lastSyncedAt = new Date();
    return { success: false, error: doc.googleAds.lastSyncError };
  }

  try {
    // 1. Exchange refresh token for fresh access token
    const tokenRes = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 15000 },
    );
    const accessToken = tokenRes.data?.access_token;
    if (!accessToken) {
      throw new Error("Failed to exchange Google refresh token for access token.");
    }

    // 2. Query campaign metrics via Google Ads REST searchStream
    const query = `
      SELECT
        campaign.id,
        campaign.name,
        campaign.status,
        metrics.cost_micros,
        metrics.impressions,
        metrics.clicks,
        metrics.ctr,
        metrics.average_cpc,
        metrics.conversions,
        metrics.conversions_value
      FROM campaign
      WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'
      ORDER BY metrics.cost_micros DESC
      LIMIT 25
    `;

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "developer-token": developerToken,
      "Content-Type": "application/json",
    };
    if (managerAccountId) headers["login-customer-id"] = managerAccountId;

    const adsRes = await axios.post(
      `https://googleads.googleapis.com/v17/customers/${customerId}/googleAds:searchStream`,
      { query },
      { headers, timeout: 20000 },
    );

    const chunks = Array.isArray(adsRes.data) ? adsRes.data : [adsRes.data];
    const results = chunks.flatMap((chunk) => chunk?.results || []);

    let totalSpend = 0;
    let totalImpressions = 0;
    let totalClicks = 0;
    let totalConversions = 0;
    let totalConvValue = 0;

    const campaigns = results.map((r) => {
      const spend = (Number(r.metrics?.costMicros) || 0) / 1e6;
      const impressions = Number(r.metrics?.impressions) || 0;
      const clicks = Number(r.metrics?.clicks) || 0;
      const ctr = (Number(r.metrics?.ctr) || 0) * 100;
      const cpc = (Number(r.metrics?.averageCpc) || 0) / 1e6;
      const conversions = Number(r.metrics?.conversions) || 0;
      const convValue = Number(r.metrics?.conversionsValue) || 0;
      const roas = spend > 0 ? convValue / spend : 0;

      totalSpend += spend;
      totalImpressions += impressions;
      totalClicks += clicks;
      totalConversions += conversions;
      totalConvValue += convValue;

      return {
        campaignId: String(r.campaign?.id || ""),
        name: r.campaign?.name || "Unnamed Campaign",
        status: r.campaign?.status || "",
        spend: +spend.toFixed(2),
        impressions,
        clicks,
        ctr: +ctr.toFixed(2),
        cpc: +cpc.toFixed(2),
        conversions: +conversions.toFixed(2),
        roas: +roas.toFixed(2),
      };
    });

    const overallCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
    const overallCpc = totalClicks > 0 ? totalSpend / totalClicks : 0;
    const costPerConversion = totalConversions > 0 ? totalSpend / totalConversions : 0;
    const overallRoas = totalSpend > 0 ? totalConvValue / totalSpend : 0;

    doc.googleAdsSnapshot = {
      startDate,
      endDate,
      spend: +totalSpend.toFixed(2),
      impressions: totalImpressions,
      clicks: totalClicks,
      reach: 0,
      ctr: +overallCtr.toFixed(2),
      cpc: +overallCpc.toFixed(2),
      conversions: +totalConversions.toFixed(2),
      costPerConversion: +costPerConversion.toFixed(2),
      roas: +overallRoas.toFixed(2),
      campaigns,
      syncedAt: new Date(),
    };
    doc.googleAds.lastSyncedAt = new Date();
    doc.googleAds.lastSyncStatus = "success";
    doc.googleAds.lastSyncError = "";

    return { success: true, snapshot: doc.googleAdsSnapshot };
  } catch (err) {
    const apiErr = err.response?.data?.error;
    const msg =
      apiErr?.message ||
      (Array.isArray(err.response?.data) && err.response.data[0]?.error?.message) ||
      err.message ||
      "Google Ads API error";
    doc.googleAds.lastSyncedAt = new Date();
    doc.googleAds.lastSyncStatus = "error";
    doc.googleAds.lastSyncError = msg;
    return { success: false, error: msg };
  }
}

// POST /api/integrations/ads/:companyId/sync
export const syncBrandAds = async (req, res) => {
  try {
    const { companyId } = req.params;
    const now = new Date();
    const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1)
      .toISOString()
      .split("T")[0];
    const defaultEnd = now.toISOString().split("T")[0];
    const startDate = req.body?.startDate || req.query?.startDate || defaultStart;
    const endDate = req.body?.endDate || req.query?.endDate || defaultEnd;

    const doc = await BrandAdConfig.findOne({ companyId });
    if (!doc) {
      return res.status(404).json({
        success: false,
        message: "No ad configuration saved for this brand yet.",
      });
    }

    const [metaResult, googleResult] = await Promise.all([
      syncMetaAdsForBrand(doc, startDate, endDate),
      syncGoogleAdsForBrand(doc, startDate, endDate),
    ]);

    await doc.save();

    res.json({
      success: true,
      data: {
        config: sanitizeAdConfig(doc),
        syncResults: {
          metaAds: metaResult,
          googleAds: googleResult,
        },
      },
    });
  } catch (err) {
    console.error("Error syncing brand ads:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/integrations/ads/:companyId/metrics
export const getBrandAdMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const config = await BrandAdConfig.findOne({ companyId }).lean();
    if (!config) {
      return res.json({
        success: true,
        data: {
          companyId,
          metaAds: { configured: false, snapshot: null },
          googleAds: { configured: false, snapshot: null },
        },
      });
    }

    res.json({
      success: true,
      data: {
        companyId,
        metaAds: {
          configured: Boolean(config.metaAds?.enabled && config.metaAds?.adAccountId),
          currency: config.metaAds?.currency || "INR",
          lastSyncedAt: config.metaAds?.lastSyncedAt || null,
          lastSyncStatus: config.metaAds?.lastSyncStatus || "idle",
          lastSyncError: config.metaAds?.lastSyncError || "",
          snapshot: config.metaAdsSnapshot || null,
        },
        googleAds: {
          configured: Boolean(config.googleAds?.enabled && config.googleAds?.customerId),
          currency: config.googleAds?.currency || "INR",
          lastSyncedAt: config.googleAds?.lastSyncedAt || null,
          lastSyncStatus: config.googleAds?.lastSyncStatus || "idle",
          lastSyncError: config.googleAds?.lastSyncError || "",
          snapshot: config.googleAdsSnapshot || null,
        },
      },
    });
  } catch (err) {
    console.error("Error getting brand ad metrics:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
