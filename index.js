const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError, onCall } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { logger } = require("firebase-functions");
const { createHash } = require("node:crypto");
const nodemailer = require("nodemailer");

initializeApp();

const openAiApiKey = defineSecret("OPENAI_API_KEY");
const gmailAppPassword = defineSecret("GMAIL_APP_PASSWORD");
const db = getFirestore();
const DEVELOPER_EMAIL = "madusha.cmec@gmail.com";
const MAX_MESSAGES = 12;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_REQUESTS_PER_MINUTE = 8;

exports.askAssistant = onCall(
  {
    secrets: [openAiApiKey],
    timeoutSeconds: 60
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in to use the AI assistant.");
    }

    const messages = request.data?.messages;
    if (
      !Array.isArray(messages)
      || messages.length === 0
      || messages.length > MAX_MESSAGES
      || messages.some((message) =>
        !message
        || !["user", "assistant"].includes(message.role)
        || typeof message.content !== "string"
        || message.content.trim().length === 0
        || message.content.length > (message.role === "user" ? MAX_MESSAGE_LENGTH : 6000)
      )
      || messages[messages.length - 1].role !== "user"
    ) {
      throw new HttpsError("invalid-argument", "Send a valid conversation with a question of at most 2,000 characters.");
    }

    const now = Date.now();
    const rateLimitRef = db.collection("_assistantRateLimits").doc(request.auth.uid);
    await db.runTransaction(async (transaction) => {
      const rateLimitDoc = await transaction.get(rateLimitRef);
      const timestamps = rateLimitDoc.get("timestamps");
      const recentTimestamps = Array.isArray(timestamps)
        ? timestamps.filter((timestamp) => Number.isSafeInteger(timestamp) && timestamp > now - 60_000)
        : [];
      if (recentTimestamps.length >= MAX_REQUESTS_PER_MINUTE) {
        throw new HttpsError("resource-exhausted", "You've reached the assistant request limit. Please wait a minute and try again.");
      }
      transaction.set(rateLimitRef, {
        timestamps: [...recentTimestamps, now],
        updatedAt: Timestamp.fromMillis(now)
      });
    });

    const apiKey = openAiApiKey.value();
    if (!apiKey) {
      throw new HttpsError("failed-precondition", "The AI provider key is not configured on the server.");
    }

    try {
      const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          instructions: "You are NBA Hub AI, a helpful conversational assistant. Answer general questions and help users with NBA Hub features, basketball, and related topics. Be clear, friendly, and honest about uncertainty. You do not have live web access or current game scores, so never claim that you checked them. Do not ask for passwords, verification codes, or other secrets.",
          input: messages.map(({ role, content }) => ({ role, content: content.trim() })),
          max_output_tokens: 800,
          store: false
        }),
        signal: AbortSignal.timeout(45_000)
      });

      if (!response.ok) {
        logger.error("AI provider returned an error.", { status: response.status });
        throw new HttpsError("unavailable", "The AI service is temporarily unavailable. Please try again.");
      }

      const result = await response.json();
      const answer = (result.output || [])
        .flatMap((item) => item.content || [])
        .filter((part) => part.type === "output_text" || part.type === "refusal")
        .map((part) => part.text || part.refusal || "")
        .join("\n")
        .trim();

      if (!answer) {
        logger.error("AI provider returned no text output.");
        throw new HttpsError("unavailable", "The AI service returned no answer. Please try again.");
      }

      return { text: answer };
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error("AI provider request failed.", { message: error.message });
      throw new HttpsError("unavailable", "The AI service is temporarily unavailable. Please try again.");
    }
  }
);

async function enforceContactRateLimit(identifier, maximum, windowMs) {
  const documentId = createHash("sha256").update(identifier).digest("hex");
  const rateLimitRef = db.collection("_contactRateLimits").doc(documentId);
  const now = Date.now();
  await db.runTransaction(async (transaction) => {
    const rateLimitDoc = await transaction.get(rateLimitRef);
    const timestamps = rateLimitDoc.get("timestamps");
    const recentTimestamps = Array.isArray(timestamps)
      ? timestamps.filter((timestamp) => Number.isSafeInteger(timestamp) && timestamp > now - windowMs)
      : [];
    if (recentTimestamps.length >= maximum) {
      throw new HttpsError("resource-exhausted", "Too many submissions. Please wait before trying again.");
    }
    transaction.set(rateLimitRef, {
      timestamps: [...recentTimestamps, now],
      updatedAt: Timestamp.fromMillis(now)
    });
  });
}

function isValidEmail(email) {
  return typeof email === "string"
    && email.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

exports.sendSiteMessage = onCall(
  {
    secrets: [gmailAppPassword],
    timeoutSeconds: 60
  },
  async (request) => {
    const payload = request.data || {};
    let replyTo;
    let subject;
    let text;

    if (payload.type === "help") {
      const name = typeof payload.name === "string" ? payload.name.trim().replace(/\s+/g, " ") : "";
      const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
      const topic = payload.topic;
      const message = typeof payload.message === "string" ? payload.message.trim() : "";
      const validTopics = [
        "Account or sign-in",
        "Community, chat, or moderation",
        "Website bug or feature request",
        "Other"
      ];

      if (
        name.length < 1
        || name.length > 80
        || !isValidEmail(email)
        || !validTopics.includes(topic)
        || message.length < 1
        || message.length > 1500
      ) {
        throw new HttpsError("invalid-argument", "Check the name, email, topic, and request length, then try again.");
      }

      await enforceContactRateLimit(`help-email:${email}`, 3, 60 * 60 * 1000);
      if (request.rawRequest?.ip) {
        await enforceContactRateLimit(`help-ip:${request.rawRequest.ip}`, 10, 60 * 60 * 1000);
      }

      replyTo = { name, address: email };
      subject = `NBA Hub help request: ${topic}`;
      text = `New NBA Hub help request\n\nName: ${name}\nReply email: ${email}\nTopic: ${topic}\n\nRequest:\n${message}`;
    } else if (payload.type === "review") {
      if (!request.auth || request.auth.token.email_verified !== true || !isValidEmail(request.auth.token.email)) {
        throw new HttpsError("failed-precondition", "Sign in and verify your account email before sending a review.");
      }

      const title = typeof payload.title === "string" ? payload.title.trim().replace(/[\r\n]+/g, " ") : "";
      const content = typeof payload.content === "string" ? payload.content.trim() : "";
      const rating = Number(payload.rating);
      if (
        title.length < 1
        || title.length > 100
        || content.length < 1
        || content.length > 1500
        || !Number.isInteger(rating)
        || rating < 1
        || rating > 5
      ) {
        throw new HttpsError("invalid-argument", "Check the review title, content, and star rating, then try again.");
      }

      await enforceContactRateLimit(`review-user:${request.auth.uid}`, 5, 60 * 60 * 1000);
      const email = request.auth.token.email;
      const name = typeof request.auth.token.name === "string"
        ? request.auth.token.name.replace(/[\r\n]+/g, " ").slice(0, 80)
        : "NBA Hub member";
      replyTo = { name, address: email };
      subject = `NBA Hub review (${rating}/5): ${title}`;
      text = `New NBA Hub review\n\nFrom: ${name}\nReply email: ${email}\nRating: ${rating}/5\nTitle: ${title}\n\nReview:\n${content}`;
    } else {
      throw new HttpsError("invalid-argument", "Choose a valid message type.");
    }

    const appPassword = gmailAppPassword.value();
    if (!appPassword) {
      throw new HttpsError("failed-precondition", "The developer email sender is not configured on the server.");
    }

    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: DEVELOPER_EMAIL,
        pass: appPassword.replace(/\s/g, "")
      },
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000
    });

    try {
      await transporter.sendMail({
        from: { name: "NBA Hub", address: DEVELOPER_EMAIL },
        to: DEVELOPER_EMAIL,
        replyTo,
        subject,
        text
      });
      return { sent: true };
    } catch (error) {
      logger.error("Could not send an NBA Hub message email.", { code: error.code || "unknown" });
      throw new HttpsError("unavailable", "The email could not be sent right now. Please try again later.");
    }
  }
);
