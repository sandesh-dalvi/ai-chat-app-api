import express, { Request, Response } from "express";
import cors from "cors";
import dotenv from "dotenv";
import helmet from "helmet";

import rateLimiter from "express-rate-limit";

import { StreamChat } from "stream-chat";
import OpenAI from "openai";

import { db } from "./config/database.js";
import { chats, users } from "./db/schema.js";
import { eq } from "drizzle-orm";
import { ChatCompletionMessageParam } from "openai/resources";

dotenv.config();

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

//add rate limiter
const apiLimiter = rateLimiter({
  windowMs: 15 * 60 * 1000, //15 minutes
  max: 10,
  message: {
    error: "Too many requests from this IP, please try again after 15 minutes",
  },
});

//Initialize Stream Chat Client
const chatClient = StreamChat.getInstance(
  process.env.STREAM_API_KEY!,
  process.env.STREAM_API_SECRET!,
);

//initialize OpenRouter client
const openai = new OpenAI({
  baseURL: process.env.OPENROUTER_URL,
  apiKey: process.env.OPENROUTER_API_KEY,
});

// Register user with Stream Chat
app.post(
  "/register-user",
  apiLimiter,
  async (req: Request, res: Response): Promise<any> => {
    const { email, name } = req.body;

    if (!name || !email) {
      return res.status(400).json({ error: "Name and Email are required" });
    }
    try {
      const userId = email.replace(/[^a-zA-Z0-9_-]/g, "_");

      //Check if user exists
      const userResponse = await chatClient.queryUsers({ id: { $eq: userId } });

      if (!userResponse.users.length) {
        //add new user to stream
        await chatClient.upsertUser({
          id: userId,
          name: name,
          email: email,
          role: "user",
        } as any);
      }

      //check for user in db
      const existingUser = await db
        .select()
        .from(users)
        .where(eq(users.userId, userId));

      if (!existingUser.length) {
        console.log(
          `User ${userId} does not exist in the database. Adding them...`,
        );

        await db.insert(users).values({ userId, name, email });
      }

      res.status(200).json({ userId, name, email });
    } catch (error) {
      res.status(200).json({ error: "Internal Server Error" });
    }
  },
);

//send message to AI
app.post(
  "/chat",
  apiLimiter,
  async (req: Request, res: Response): Promise<any> => {
    const { message, userId } = req.body;

    if (!message || !userId) {
      return res.status(400).json({ error: "Message and UserId are required" });
    }

    try {
      //verify user exists
      const userResponse = await chatClient.queryUsers({ id: userId });

      if (!userResponse.users.length) {
        return res
          .status(404)
          .json({ error: "User not found. Please Resgister First" });
      }

      //check for user in db
      const existingUser = await db
        .select()
        .from(users)
        .where(eq(users.userId, userId));

      if (!existingUser.length) {
        return res
          .status(404)
          .json({ error: "User not found in database. Please Register First" });
      }

      //fetch users chat history for context
      const chatHitory = await db
        .select()
        .from(chats)
        .where(eq(chats.userId, userId))
        .orderBy(chats.createdAt)
        .limit(10);

      //format the chat history for openAI
      const conversation: ChatCompletionMessageParam[] = chatHitory.flatMap(
        (chat) => [
          { role: "user", content: chat.message },
          { role: "assistant", content: chat.reply },
        ],
      );

      //add latest user messages to the conversation
      conversation.push({ role: "user", content: message });

      //send message to openRouter API AI
      const response = await openai.chat.completions.create({
        model: process.env.OPENROUTER_MODEL!,
        messages: conversation as ChatCompletionMessageParam[],
      });

      const aiMessage =
        response.choices[0].message?.content ?? "No response from AI";

      //save chat to db
      await db.insert(chats).values({
        userId,
        message,
        reply: aiMessage,
      });

      //create or get a stream chat channel
      const channel = chatClient.channel("messaging", `chat-${userId}`, {
        name: "AI Chat",
        created_by_id: "ai_bot",
      } as any);

      await channel.create();
      await channel.sendMessage({ text: aiMessage, user_id: "ai_bot" });

      res.status(200).json({ reply: aiMessage });
    } catch (error) {
      console.log("Error generating AI response: ", error);

      return res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

//get chat history for a user
app.post(
  "/get-messages",
  apiLimiter,
  async (req: Request, res: Response): Promise<any> => {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({ error: "UserId is required" });
    }

    try {
      const chatHitory = await db
        .select()
        .from(chats)
        .where(eq(chats.userId, userId));

      res.status(200).json({ messages: chatHitory });
    } catch (error) {
      console.log("Error fetching chat history: ", error);

      res.status(500).json({ error: "Internal Server Error" });
    }
  },
);

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => console.log(`Server runningh on ${PORT}`));
