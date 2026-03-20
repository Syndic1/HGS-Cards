/**
 * @file Database Connection Pool
 * @description Creates and exports a shared MySQL connection pool for the Cards Against Humanity
 *   application. All database access throughout the server flows through this single pool,
 *   ensuring consistent connection management and reuse. Environment variables allow
 *   configuration per deployment without code changes.
 * @requires mysql2/promise
 */

const mysql = require('mysql2/promise');

/**
 * Shared MySQL connection pool.
 *
 * Configuration is drawn from environment variables with sensible local-development
 * defaults. The pool is created once at module load and reused across all imports.
 *
 * Pool behaviour notes:
 *  - `waitForConnections: true` queues callers when all 20 connections are busy rather
 *    than immediately throwing an error.
 *  - `connectionLimit: 20` caps simultaneous connections to avoid overwhelming the
 *    database server; this is sufficient for the expected concurrency of a party game.
 *  - `queueLimit: 0` places no upper bound on the waiting queue, so no request is
 *    rejected purely because of queue depth.
 */
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306', 10), // Ensure the port is always an integer
  user: process.env.DB_USER || 'cah_user',
  password: process.env.DB_PASSWORD || 'changeme',
  database: process.env.DB_NAME || 'cah_game',
  waitForConnections: true,
  connectionLimit: 20,   // 20 concurrent connections to balance throughput with DB load
  queueLimit: 0          // 0 means unlimited queuing; callers will wait indefinitely
});

module.exports = pool;
