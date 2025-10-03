import WebSocket, { type RawData } from "ws";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";

export type TwitterApiClientOptions = {
  apiKey: string;
  websocketUrl?: string;
};

type MessageSubscriber = (message: string) => void;
type ParsedTwitterMessage = Record<string, unknown> & {
  event_type?: string;
};

const defaultWebsocketUrl = "wss://ws.twitterapi.io/twitter/tweet/websocket";
const twitterApiMessageDirectory = path.resolve(process.cwd(), "twitterApiMessages");

const getBinarySize = (rawData: RawData): number => {
  if (typeof rawData === "string") {
    return Buffer.byteLength(rawData);
  }

  if (Array.isArray(rawData)) {
    return rawData.reduce((total, chunk) => total + chunk.length, 0);
  }

  if (rawData instanceof ArrayBuffer) {
    return rawData.byteLength;
  }

  return rawData.byteLength;
};

const toUtf8String = (rawData: RawData): string => {
  if (typeof rawData === "string") {
    return rawData;
  }

  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString("utf8");
  }

  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString("utf8");
  }

  return rawData.toString("utf8");
};

export class TwitterApiClient {
  private readonly websocket: WebSocket;
  private readonly subscribers = new Set<MessageSubscriber>();

  constructor(options: TwitterApiClientOptions) {
    const websocketUrl = options.websocketUrl ?? defaultWebsocketUrl;

    this.ensureMessageDirectory();

    this.websocket = new WebSocket(websocketUrl, {
      headers: {
        "x-api-key": options.apiKey,
      },
    });

    this.websocket.on("open", () => {
      console.log("Connected to " + websocketUrl + ".");
    });

    this.websocket.on("message", (rawData: RawData, isBinary: boolean) => {
      this.handleMessage(rawData, isBinary);
    });

    this.websocket.on("close", (code: number, reason: Buffer) => {
      const description = reason.toString() || "no reason provided";
      console.log("WebSocket closed with code " + code + " (" + description + ").");
    });

    this.websocket.on("error", (error: Error) => {
      console.error("WebSocket error:", error);
    });
  }

  subscribe(handler: MessageSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }

  disconnect(code?: number) {
    if (
      this.websocket.readyState === WebSocket.OPEN ||
      this.websocket.readyState === WebSocket.CONNECTING
    ) {
      this.websocket.close(code);
    }
  }

  private handleMessage(rawData: RawData, isBinary: boolean) {
    if (isBinary) {
      const binarySize = getBinarySize(rawData);
      console.log("Received binary message (" + binarySize + " bytes).");
      return;
    }

    const messageText = toUtf8String(rawData);
    const parsedMessage = this.parseJsonMessage(messageText);

    if (!parsedMessage) {
      return;
    }

    if (this.isPingEvent(parsedMessage)) {
      this.notifySubscribers(messageText);
      return;
    }

    this.archiveMessage(JSON.stringify(parsedMessage, null, 2));
  }

  private parseJsonMessage(messageText: string): ParsedTwitterMessage | undefined {
    try {
      const parsed = JSON.parse(messageText);

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        console.warn("Ignoring non-object JSON message from Twitter API.");
        return undefined;
      }

      const result = parsed as Record<string, unknown>;
      return result;
    } catch (error) {
      console.warn("Failed to parse Twitter API message as JSON.", error);
      return undefined;
    }
  }

  private isPingEvent(message: ParsedTwitterMessage): boolean {
    return message.event_type === "ping";
  }

  private async ensureMessageDirectory(): Promise<void> {
    try {
      await mkdir(twitterApiMessageDirectory, { recursive: true });
    } catch (error) {
      console.error("Failed to ensure twitterApiMessages directory exists.", error);
    }
  }

  private async archiveMessage(messageText: string): Promise<void> {
    try {
      const fileName = Date.now().toString() + ".json";
      const filePath = path.join(twitterApiMessageDirectory, fileName);
      await writeFile(filePath, messageText);
    } catch (error) {
      console.error("Failed to persist Twitter API message.", error);
    }
  }

  private notifySubscribers(message: string): void {
    for (const handler of this.subscribers) {
      try {
        handler(message);
      } catch (error) {
        console.error("Message subscriber threw an error.", error);
      }
    }
  }
}
