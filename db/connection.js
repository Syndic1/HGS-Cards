const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  user: process.env.DB_USER || 'cah_user',
  password: process.env.DB_PASSWORD || 'changeme',
  database: process.env.DB_NAME || 'cah_game',
  waitForConnections: true,
  connectionLimit: 20
});

/** Run `fn(conn)` in a transaction: commit on return, roll back on throw. */
pool.tx = async (fn) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
};

module.exports = pool;
