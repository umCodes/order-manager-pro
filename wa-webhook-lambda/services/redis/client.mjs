import Redis from "ioredis";

let client;

/**
 * One shared connection, reused across invocations while the Lambda stays
 * warm. Between invocations the Lambda is frozen, so the connection can go
 * stale (the Redis host drops idle connections); these limits make a command
 * on a dead connection fail or reconnect within seconds, instead of retrying
 * until the Lambda times out.
 */
export function getRedisClient() {
    if (!client) {
        client = new Redis(process.env.REDIS_URL, {
            connectTimeout: 5000,
            commandTimeout: 5000,
            maxRetriesPerRequest: 3,
            keepAlive: 10000,
        });
        // Without a listener, ioredis reports connection errors only as "Unhandled error event".
        client.on("error", (error) => console.error("Redis client error:", error));
    }
    return client;
}
