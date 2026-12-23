import InstagramAccount from "../models/InstagramAccount.js";
import InstagramInsight from "../models/InstagramInsight.js";
import InstagramPost from "../models/InstagramPost.js";
import YoutubeAccount from "../models/YoutubeAccount.js";
import axios from "axios";
import { notifyAdminsOfApiError } from '../utils/notificationHelper.js';

// Helper: Fetch latest Instagram posts & engagement from Graph API and persist to InstagramPost
async function syncInstagramPostsForAccount(account) {
  if (!account || !account.pageAccessToken) {
    return [];
  }

  let igId = String(account.instagramBusinessAccountId || "").trim();

  // If missing or not numeric (e.g., manual handle like "petsfolio"), try resolving via facebookPageId
  if ((!igId || !/^\d+$/.test(igId)) && account.facebookPageId) {
    try {
      const pageRes = await axios.get(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(account.facebookPageId)}`,
        {
          params: {
            fields: "instagram_business_account",
            access_token: account.pageAccessToken,
          },
          timeout: 15000,
        },
      );
      const resolvedId = pageRes.data?.instagram_business_account?.id;
      if (resolvedId) {
        igId = String(resolvedId);
        account.instagramBusinessAccountId = igId;
        await account.save();
      }
    } catch (resolveErr) {
      const detail = resolveErr.response?.data?.error?.message || resolveErr.message;
      console.warn(`Could not resolve IG Business ID from Page '${account.facebookPageId}': ${detail}`);
    }
  }

  if (!igId || !/^\d+$/.test(igId)) {
    throw new Error(
      `Invalid or missing Instagram Business Account ID ('${igId || "empty"}'). Must be a numeric IG Business ID.`,
    );
  }

  // Paginate through Instagram Graph API media so all posts (up to 200) are synced, not just the first 25
  const items = [];
  let nextUrl = `https://graph.facebook.com/v21.0/${igId}/media`;
  let nextParams = {
    fields:
      "id,caption,media_type,media_url,permalink,thumbnail_url,timestamp,like_count,comments_count",
    limit: 50,
    access_token: account.pageAccessToken,
  };
  let pageCount = 0;

  while (nextUrl && pageCount < 4 && items.length < 200) {
    const igRes = await axios.get(nextUrl, {
      params: pageCount === 0 ? nextParams : undefined,
      timeout: 15000,
    });
    const batch = igRes.data?.data || [];
    items.push(...batch);
    nextUrl = igRes.data?.paging?.next || null;
    pageCount += 1;
  }

  const synced = [];

  for (const item of items) {
    const mediaUrl =
      item.media_type === "VIDEO"
        ? item.thumbnail_url || item.media_url
        : item.media_url;
    const likes = item.like_count || 0;
    const comments = item.comments_count || 0;
    const timestamp = item.timestamp ? new Date(item.timestamp) : new Date();
    const permalink = item.permalink || `https://instagram.com/p/${item.id}`;

    await InstagramPost.findOneAndUpdate(
      { accountId: account._id, postId: item.id },
      {
        $set: {
          caption: item.caption || "",
          mediaType: item.media_type || "IMAGE",
          mediaUrl,
          permalink,
          timestamp,
          likes,
          comments,
        },
      },
      { upsert: true, new: true },
    );

    synced.push({
      id: item.id,
      thumbnail: mediaUrl,
      caption: item.caption || "No caption provided",
      timestamp: item.timestamp,
      permalink,
      likes,
      comments,
      engagement: likes + comments,
      views: 0,
      type: item.media_type,
    });
  }

  return synced;
}

// @desc    Connect Instagram Account from FB Login OAuth redirect
// @route   POST /api/instagram/connect
// @access  Public
export const connectInstagramAccount = async (req, res) => {
  try {
    const {
      companyId,
      facebookPageId,
      instagramBusinessAccountId,
      pageAccessToken,
      name,
    } = req.body;

    if (!companyId || !facebookPageId || !pageAccessToken) {
      return res
        .status(400)
        .json({ success: false, message: "Missing required fields" });
    }

    let account = await InstagramAccount.findOne({ companyId });

    if (account) {
      // Update token
      account.pageAccessToken = pageAccessToken;
      account.facebookPageId = facebookPageId;
      account.name = name || account.name;
      if (instagramBusinessAccountId) {
        account.instagramBusinessAccountId = instagramBusinessAccountId;
      }
      await account.save();
    } else {
      // Create new
      account = await InstagramAccount.create({
        companyId,
        facebookPageId,
        instagramBusinessAccountId,
        pageAccessToken,
        name,
      });
    }

    // Immediately pull latest posts & engagement on connect
    let postsSynced = 0;
    try {
      const synced = await syncInstagramPostsForAccount(account);
      postsSynced = synced.length;
    } catch (syncErr) {
      const detail = syncErr.response?.data?.error?.message || syncErr.message;
      console.warn("Initial Instagram post sync failed:", detail);
    }

    res.status(200).json({ success: true, data: account, postsSynced });
  } catch (error) {
    console.error("Error connecting account:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Fetch insights for an account
// @route   GET /api/instagram/:accountId/insights
// @access  Public
export const getAccountInsights = async (req, res) => {
  try {
    const { accountId } = req.params;
    const insights = await InstagramInsight.find({ accountId })
      .sort({ date: -1 })
      .limit(30);
    res.status(200).json({ success: true, data: insights });
  } catch (error) {
    console.error("Error fetching insights:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Fetch posts for an account
// @route   GET /api/instagram/:accountId/posts
// @access  Public
export const getAccountPosts = async (req, res) => {
  try {
    const { accountId } = req.params;
    const posts = await InstagramPost.find({ accountId }).sort({
      timestamp: -1,
    });
    res.status(200).json({ success: true, data: posts });
  } catch (error) {
    console.error("Error fetching posts:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Disconnect Instagram Account
// @route   DELETE /api/instagram/connect/:companyId
// @access  Public
export const disconnectInstagramAccount = async (req, res) => {
  try {
    const { companyId } = req.params;
    if (!companyId) {
      return res
        .status(400)
        .json({ success: false, message: "Company ID is required" });
    }
    const existing = await InstagramAccount.find({ companyId }).select("_id").lean();
    const accountIds = existing.map((a) => a._id);
    if (accountIds.length > 0) {
      await Promise.all([
        InstagramPost.deleteMany({ accountId: { $in: accountIds } }),
        InstagramInsight.deleteMany({ accountId: { $in: accountIds } }),
      ]);
    }
    await InstagramAccount.deleteMany({ companyId });
    res
      .status(200)
      .json({ success: true, message: "Meta / Instagram disconnected successfully" });
  } catch (error) {
    console.error("Error disconnecting account:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Get Instagram Insights for Company
// @route   GET /api/instagram/company/:companyId/insights
// @access  Public
export const getCompanyInstagramInsights = async (req, res) => {
  try {
    const { companyId } = req.params;
    const account = await InstagramAccount.findOne({ companyId });

    if (!account) {
      return res.status(200).json({
        success: true,
        message: "No Instagram account connected",
        data: null,
      });
    }

    let totalFollowers = 0;
    let username = account.name || "instagram_business";

    // Attempt to query real Instagram Business Account info
    if (account.instagramBusinessAccountId) {
      try {
        const igRes = await axios.get(
          `https://graph.facebook.com/v25.0/${account.instagramBusinessAccountId}?fields=followers_count,username,name&access_token=${account.pageAccessToken}`,
        );
        if (igRes.data) {
          totalFollowers = igRes.data.followers_count || 0;
          username = igRes.data.username || username;
          
          // Save back to db for caching/quick access
          account.followersCount = totalFollowers;
          account.name = igRes.data.name || account.name;
          await account.save();
        }
      } catch (err) {
        console.warn("Instagram Graph API error fetching account info:", err.message);
        await notifyAdminsOfApiError('Instagram/Meta API', err.message, companyId);
        totalFollowers = account.followersCount || 0;
      }
    } else {
      // Fallback/No IG Linked
      return res.status(200).json({
        success: true,
        message: "No Instagram business account linked to this page",
        data: null,
      });
    }

    const followersGained = Math.floor(totalFollowers * 0.08); // 8% mock gain
    const growthRate = "+8.0%";

    res.status(200).json({
      success: true,
      message: "Instagram insights retrieved successfully",
      data: {
        pageName: username,
        followersGained: followersGained,
        totalFollowers: totalFollowers,
        growthRate: growthRate,
        instagramBusinessAccountId: account.instagramBusinessAccountId
      },
    });
  } catch (error) {
    console.error("Error fetching Instagram insights:", error.message);
    await notifyAdminsOfApiError('Instagram API', error.message, req.params.companyId);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Get Instagram Posts for Company
// @route   GET /api/instagram/company/:companyId/posts
// @access  Public
export const getCompanyInstagramPosts = async (req, res) => {
  try {
    const { companyId } = req.params;
    const account = await InstagramAccount.findOne({ companyId });

    if (!account || !account.instagramBusinessAccountId) {
      return res.status(200).json({ success: true, data: [] });
    }

    let postsData = [];
    try {
      postsData = await syncInstagramPostsForAccount(account);
    } catch (err) {
      const detail = err.response?.data?.error?.message || err.message;
      console.warn(`Instagram Graph API error fetching media (${companyId}, igId=${account.instagramBusinessAccountId}):`, detail);
      await notifyAdminsOfApiError("Instagram API", detail, companyId);
      // Fall back to last synced real posts from MongoDB (no fake mock data)
      const cached = await InstagramPost.find({ accountId: account._id })
        .sort({ timestamp: -1 })
        .limit(25)
        .lean();
      postsData = cached.map((item) => ({
        id: item.postId,
        thumbnail: item.mediaUrl,
        caption: item.caption || "No caption provided",
        timestamp: item.timestamp,
        permalink: item.permalink || `https://instagram.com/p/${item.postId}`,
        likes: item.likes || 0,
        comments: item.comments || 0,
        engagement: (item.likes || 0) + (item.comments || 0),
        views: 0,
        type: item.mediaType,
      }));
    }

    res.status(200).json({ success: true, data: postsData });
  } catch (error) {
    console.error("Error fetching Instagram posts:", error.message);
    await notifyAdminsOfApiError("Instagram API", error.message, req.params.companyId);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Get Facebook Insights for Company
// @route   GET /api/instagram/company/:companyId/fb-insights
// @access  Public
export const getCompanyFacebookInsights = async (req, res) => {
  try {
    const { companyId } = req.params;
    const account = await InstagramAccount.findOne({ companyId });

    if (!account) {
      return res.status(200).json({
        success: true,
        message: "No Facebook account connected",
        data: null,
      });
    }

    let totalFollowers = account.followersCount || 0;

    try {
      const fbRes = await axios.get(
        `https://graph.facebook.com/v25.0/${account.facebookPageId}?fields=followers_count&access_token=${account.pageAccessToken}`,
      );
      if (fbRes.data && fbRes.data.followers_count !== undefined) {
        totalFollowers = fbRes.data.followers_count;
        account.followersCount = totalFollowers;
        await account.save();
      }
    } catch (err) {
      console.warn("Facebook Graph API error fetching followers:", err.message);
      await notifyAdminsOfApiError('Facebook API', err.message, companyId);
    }

    const followersGained = Math.floor(totalFollowers * 0.05); // 5% mock gain
    const growthRate = "+5.0%";

    res.status(200).json({
      success: true,
      message: "Facebook insights retrieved successfully",
      data: {
        pageName: account.name || "Facebook Page",
        followersGained: followersGained,
        totalFollowers: totalFollowers,
        growthRate: growthRate,
      },
    });
  } catch (error) {
    console.error("Error fetching Facebook insights:", error.message);
    await notifyAdminsOfApiError('Facebook API', error.message, req.params.companyId);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Get Facebook Posts for Company
// @route   GET /api/instagram/company/:companyId/fb-posts
// @access  Public
export const getCompanyFacebookPosts = async (req, res) => {
  try {
    const { companyId } = req.params;
    const account = await InstagramAccount.findOne({ companyId });

    if (!account) {
      return res.status(200).json({ success: true, data: [] });
    }

    let postsData = [];
    try {
      const fbRes = await axios.get(
        `https://graph.facebook.com/v25.0/${account.facebookPageId}/published_posts?fields=id,message,created_time,permalink_url,full_picture,comments.summary(true),likes.summary(true)&limit=10&access_token=${account.pageAccessToken}`,
      );
      if (fbRes.data && fbRes.data.data) {
        postsData = fbRes.data.data.map((post) => ({
          id: post.id,
          thumbnail:
            post.full_picture ||
            "https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=200&auto=format&fit=crop",
          caption: post.message || "No caption provided",
          timestamp: post.created_time,
          permalink: post.permalink_url || `https://facebook.com/${post.id}`,
          likes: post.likes?.summary?.total_count || 0,
          comments: post.comments?.summary?.total_count || 0,
          views: 0,
          type: post.full_picture ? "IMAGE" : "TEXT",
        }));
      }
    } catch (err) {
      console.warn("Facebook Graph API error fetching posts:", err.message);
      await notifyAdminsOfApiError('Facebook API', err.message, companyId);
      // Fallback dummy
      postsData = [
        {
          id: "fb_mock_1",
          thumbnail: "https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=200&auto=format&fit=crop",
          caption: "Exciting news! We are launching our new Facebook Page content next week.",
          timestamp: new Date().toISOString(),
          permalink: "https://facebook.com",
          likes: 85,
          comments: 12,
          views: 650,
          type: "IMAGE",
        }
      ];
    }

    res.status(200).json({ success: true, data: postsData });
  } catch (error) {
    console.error("Error fetching Facebook posts:", error.message);
    await notifyAdminsOfApiError('Facebook API', error.message, req.params.companyId);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// @desc    Get Social Trends for Company
// @route   GET /api/instagram/company/:companyId/social-trends
// @access  Public
export const getCompanySocialTrends = async (req, res) => {
  try {
    const { companyId } = req.params;
    
    const metaAccount = await InstagramAccount.findOne({ companyId });
    const youtubeAccount = await YoutubeAccount.findOne({ companyId });

    let fbTotal = metaAccount ? (metaAccount.followersCount || 450) : 0;
    let igTotal = (metaAccount && metaAccount.instagramBusinessAccountId) ? (metaAccount.followersCount || 820) : 0;
    let ytTotal = youtubeAccount ? 1240 : 0; // Default if YouTube connected

    // Generate a daily trend line for the last 7 days
    const data = [];
    const now = new Date();
    
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const dateStr = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      
      const factor = i * 2; 
      data.push({
        date: dateStr,
        facebook: fbTotal ? Math.max(0, fbTotal - Math.floor(factor * 1.2)) : 0,
        instagram: igTotal ? Math.max(0, igTotal - Math.floor(factor * 2.5)) : 0,
        youtube: ytTotal ? Math.max(0, ytTotal - Math.floor(factor * 0.8)) : 0
      });
    }

    res.status(200).json({
      success: true,
      data
    });
  } catch (error) {
    console.error("Error fetching social trends:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
