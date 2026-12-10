const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { MongoClient } = require("mongodb");
const { STAFF, ATTENDANCE, expand } = require("./seed");

const ROOT = __dirname;
const scrypt = promisify(crypto.scrypt);

// Minimal .env loader (no extra dependency). Real environment variables win.
(function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trim().startsWith("#")) return;
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  });
})();

const PORT = Number(process.env.PORT || 3000);
const HOST = "127.0.0.1";
const IS_VERCEL = Boolean(process.env.VERCEL);
const LEAVE_YEARS = [2026, 2027];
const GOOGLE_SHEET_ID = "1R1irF7KGxeoJiWrWFQ_AAJA8aXKfz-tXe-6o2iDN9is";
const GOOGLE_SHEET_GID = "170293863";
const SESSION_COOKIE = "cg_session";
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const YEAR = 2026;
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

let client = null;
let db = null;
let readyPromise = null;
let staffCount = STAFF.length;

function getDatabaseConfig() {
  const uri = (process.env.MONGODB_URI || process.env.MONGODB_ATLAS_URI || "").trim();
  if (!uri) {
    throw new Error(
      "MongoDB connection is not configured. Set MONGODB_URI in Vercel > Settings > Environment Variables, then redeploy."
    );
  }

  let parsedUri;
  try {
    parsedUri = new URL(uri);
  } catch (error) {
    throw new Error("MONGODB_URI must be a valid MongoDB connection string.");
  }
  if (parsedUri.protocol !== "mongodb:" && parsedUri.protocol !== "mongodb+srv:") {
    throw new Error("MONGODB_URI must use the mongodb:// or mongodb+srv:// protocol.");
  }

  const database = process.env.MONGODB_DATABASE ||
    decodeURIComponent(parsedUri.pathname.replace(/^\/+/, "")) || "cg_checkin";
  const host = parsedUri.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopbackHost = host === "localhost" || host.endsWith(".localhost") ||
    host === "::1" || host.startsWith("127.");
  if (IS_VERCEL && isLoopbackHost) {
    throw new Error("Vercel cannot connect to localhost. Use a remotely reachable MongoDB Atlas cluster.");
  }
  return { uri, database };
}

async function connectToMongoDB(config) {
  const nextClient = new MongoClient(config.uri, { maxPoolSize: IS_VERCEL ? 5 : 10 });
  try {
    await nextClient.connect();
    return { client: nextClient, db: nextClient.db(config.database) };
  } catch (error) {
    await nextClient.close().catch(() => {});
    throw error;
  }
}

async function disconnectFromMongoDB() {
  const activeClient = client;
  client = null;
  db = null;
  if (activeClient) await activeClient.close();
}

function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sessionToken(request) {
  const cookies = (request.headers.cookie || "").split(";");
  const entry = cookies.find((cookie) => cookie.trim().startsWith(SESSION_COOKIE + "="));
  if (!entry) return null;
  const token = entry.trim().slice(SESSION_COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function setSessionCookie(response, token) {
  const secure = IS_VERCEL ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    SESSION_COOKIE + "=" + token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
      SESSION_TTL_SECONDS + secure,
  );
}

function clearSessionCookie(response) {
  const secure = IS_VERCEL ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    SESSION_COOKIE + "=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" + secure,
  );
}

async function authenticate(request) {
  const token = sessionToken(request);
  if (!token) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const session = await db.collection("sessions").findOne({
    tokenHash,
    expiresAt: { $gt: new Date() },
  });
  if (!session) return null;
  const user = await db.collection("users").findOne(
    { _id: session.userId },
    { projection: { email: 1 } },
  );
  return user ? { email: user.email } : null;
}

async function issueSession(userId, response) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const sessions = db.collection("sessions");
  await sessions.deleteMany({ expiresAt: { $lte: new Date() } });
  await sessions.insertOne({
    tokenHash,
    userId,
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
    createdAt: new Date(),
  });
  setSessionCookie(response, token);
}

async function registerAccount(body, response) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError("Registration details are required.", 400);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw httpError("Enter a valid email address.", 400);
  }
  if (Buffer.byteLength(password, "utf8") < 12 || Buffer.byteLength(password, "utf8") > 1024) {
    throw httpError("Password must be between 12 and 1024 bytes.", 400);
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await scrypt(password, salt, 64);
  let user;
  try {
    const result = await db.collection("users").insertOne({
      email,
      passwordSalt: salt,
      passwordHash: passwordHash.toString("hex"),
      createdAt: new Date(),
    });
    user = { _id: result.insertedId };
  } catch (error) {
    if (error.code === 11000) throw httpError("An account already exists for this email.", 409);
    throw error;
  }
  await issueSession(user._id, response);
  return { authenticated: true, email };
}

async function loginAccount(body, response) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError("Enter your email and password.", 400);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const user = await db.collection("users").findOne({ email });
  if (!user || Buffer.byteLength(password, "utf8") > 1024) {
    throw httpError("Invalid email or password.", 401);
  }
  const passwordHash = await scrypt(password, user.passwordSalt, 64);
  const savedHash = Buffer.from(user.passwordHash, "hex");
  if (savedHash.length !== passwordHash.length || !crypto.timingSafeEqual(savedHash, passwordHash)) {
    throw httpError("Invalid email or password.", 401);
  }
  await issueSession(user._id, response);
  return { authenticated: true, email: user.email };
}

async function logoutAccount(request, response) {
  const token = sessionToken(request);
  if (token) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await db.collection("sessions").deleteOne({ tokenHash });
  }
  clearSessionCookie(response);
  return { ok: true };
}

// ---------- database setup ----------

async function initDatabase() {
  const config = getDatabaseConfig();
  const connection = await connectToMongoDB(config);
  const nextClient = connection.client;
  const nextDb = connection.db;
  try {
    await Promise.all([
      nextDb.collection("users").createIndex({ email: 1 }, { unique: true }),
      nextDb.collection("sessions").createIndex({ tokenHash: 1 }, { unique: true }),
      nextDb.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      nextDb.collection("staff").createIndex({ staffIndex: 1 }, { unique: true }),
      nextDb.collection("leave_taken").createIndex(
        { staffIndex: 1, leaveYear: 1, month: 1 },
        { unique: true },
      ),
      nextDb.collection("leave_entitlement").createIndex(
        { staffIndex: 1, leaveYear: 1 },
        { unique: true },
      ),
    ]);

    const attendanceCollections = await nextDb.listCollections(
      { name: "attendance" },
      { nameOnly: true },
    ).toArray();
    if (!attendanceCollections.length) await nextDb.createCollection("attendance");
    const attendanceCollection = nextDb.collection("attendance");
    await attendanceCollection.updateMany(
      { year: { $exists: false } },
      { $set: { year: YEAR } },
    );
    const indexes = await attendanceCollection.listIndexes().toArray();
    const legacyIndex = indexes.find((index) =>
      index.unique && index.key.month === 1 && index.key.staffIndex === 1 &&
      index.key.day === 1 && index.key.year === undefined,
    );
    if (legacyIndex) await attendanceCollection.dropIndex(legacyIndex.name);
    await attendanceCollection.createIndex(
      { year: 1, month: 1, staffIndex: 1, day: 1 },
      { unique: true },
    );

    if (await nextDb.collection("staff").countDocuments() === 0) await seed(nextDb);
    await attendanceCollection.updateMany(
      { syncOrigin: { $exists: false } },
      { $set: { syncOrigin: "database" } },
    );
    const staffRows = await nextDb.collection("staff").find().toArray();
    const entitlements = staffRows.flatMap((staff) => [
      { staffIndex: staff.staffIndex, leaveYear: 2026, annualLeave: staff.annualLeave },
      { staffIndex: staff.staffIndex, leaveYear: 2027, annualLeave: 18 },
    ]);
    if (entitlements.length) {
      await nextDb.collection("leave_entitlement").bulkWrite(entitlements.map((entry) => ({
        updateOne: {
          filter: { staffIndex: entry.staffIndex, leaveYear: entry.leaveYear },
          update: { $setOnInsert: entry },
          upsert: true,
        },
      })));
    }

    staffCount = staffRows.length;
    client = nextClient;
    db = nextDb;
  } catch (error) {
    await nextClient.close().catch(() => {});
    throw error;
  }
}

async function seed(database) {
  const staff = STAFF.map(([name, annualLeave], staffIndex) => ({
    staffIndex,
    name,
    annualLeave,
  }));
  await database.collection("staff").bulkWrite(staff.map((entry) => ({
    updateOne: {
      filter: { staffIndex: entry.staffIndex },
      update: { $setOnInsert: entry },
      upsert: true,
    },
  })));

  const leaveTaken = STAFF.flatMap(([, , months], staffIndex) =>
    months.map((days, month) => ({ staffIndex, leaveYear: 2026, month: month + 1, days })),
  );
  await database.collection("leave_taken").bulkWrite(leaveTaken.map((entry) => ({
    updateOne: {
      filter: { staffIndex: entry.staffIndex, leaveYear: entry.leaveYear, month: entry.month },
      update: { $setOnInsert: entry },
      upsert: true,
    },
  })));

  const attendance = [];
  for (const [monthText, rows] of Object.entries(ATTENDANCE)) {
    const month = Number(monthText);
    rows.forEach((text, staffIndex) => {
      const values = expand(text);
      for (let day = 0; day < daysInMonth(YEAR, month); day += 1) {
        attendance.push({ year: YEAR, month, staffIndex, day, value: values[day] || "." });
      }
    });
  }
  if (attendance.length) {
    await database.collection("attendance").bulkWrite(attendance.map((entry) => ({
      updateOne: {
        filter: { year: entry.year, month: entry.month, staffIndex: entry.staffIndex, day: entry.day },
        update: { $setOnInsert: entry },
        upsert: true,
      },
    })));
  }
  console.log("New MongoDB database seeded with the original 2026 data.");
}

function dbErrorMessage(error) {
  const hint = error.name === "MongoServerSelectionError"
    ? " Check that the Atlas cluster is running, the connection string is correct, and this IP is allowed in Atlas Network Access."
    : "";
  return hint + "(" + (error.code || error.name || "error") + ": " + error.message + ")";
}

function ensureReady() {
  if (!readyPromise) {
    readyPromise = initDatabase().catch((error) => {
      readyPromise = null; // retry on the next request
      throw httpError("Cannot use the MongoDB database. " + dbErrorMessage(error), 503);
    });
  }
  return readyPromise;
}

// ---------- validation ----------

function validHalfDayValue(value) {
  return Number.isFinite(value) && value >= 0 && value <= 366 && Number.isInteger(value * 2);
}

function validAttendanceValue(value) {
  if (typeof value !== "string") return false;
  if (value === "." || ["A", "H", "P", "W", "O", "U", "N"].includes(value)) return true;
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  return Number(value.slice(0, 2)) <= 23 && Number(value.slice(3, 5)) <= 59;
}

function validStaffIndex(value) {
  return Number.isInteger(value) && value >= 0 && value < staffCount;
}

function validMonth(value) {
  return Number.isInteger(value) && value >= 1 && value <= 12;
}

function validAttendanceYear(value) {
  return Number.isInteger(value) && value >= YEAR && value <= 2100;
}

function validLeaveYear(value) {
  return LEAVE_YEARS.includes(value);
}

async function getLeaveEntitlement(staffIndex, year) {
  const [staff, entitlement] = await Promise.all([
    db.collection("staff").findOne({ staffIndex }),
    db.collection("leave_entitlement").findOne({ staffIndex, leaveYear: year }),
  ]);
  return Number(entitlement ? entitlement.annualLeave : staff ? staff.annualLeave : 0);
}

async function getLeaveTakenTotal(staffIndex, year) {
  const rows = await db.collection("leave_taken").find(
    { staffIndex, leaveYear: year },
    { projection: { days: 1 } },
  ).toArray();
  return rows.reduce((total, row) => total + (Number(row.days) || 0), 0);
}

async function getLeaveStaffName(staffIndex) {
  const staff = await db.collection("staff").findOne({ staffIndex });
  return staff ? staff.name : "This staff member";
}

function validDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      row.push(field);
      field = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function normalizeStaffName(name) {
  return String(name || "").replace(/[\s.]/g, "").toUpperCase();
}

function normalizeSheetAttendance(value) {
  const text = String(value || "").trim().toUpperCase();
  if (!text) return ".";
  if (text === "***" || text === "AL") return "A";
  if (text === "PH" || text === "*PH*" || text === "*P*") return "P";
  if (text === "WFH" || text === "*WFH*") return "W";
  if (text === "OT" || text === "O") return "O";
  if (text === "H" || text === "1/2AL") return "H";
  if (text === "**" || text === "U") return "U";
  if (text === "N") return "N";
  const time = text.match(/^(\d{1,2}):(\d{2})(:\d{2})?$/);
  if (time) {
    const hour = Number(time[1]);
    const minute = Number(time[2]);
    if (hour <= 23 && minute <= 59) {
      return String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
    }
  }
  return ".";
}

async function fetchSheetAttendance(staffRows) {
  const csvPath = path.join(ROOT, "Check-In time for CG & IT & PG - CG.csv");
  const range = "A349:AL430";
  const url = `https://docs.google.com/spreadsheets/d/${GOOGLE_SHEET_ID}/gviz/tq?tqx=out:csv&gid=${GOOGLE_SHEET_GID}&range=${encodeURIComponent(range)}&cacheBust=${Date.now()}`;
  let text;
  let source;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Google Sheet returned HTTP ${response.status}.`);
    text = await response.text();
    source = "Google Sheet";
  } catch (error) {
    if (!fs.existsSync(csvPath)) throw error;
    console.warn("Google Sheet refresh failed; using local CSV:", error.message);
    text = fs.readFileSync(csvPath, "utf8");
    source = "local CSV fallback";
  }
  const rows = parseCsv(text);
  const result = {};
  const monthNames = {
    JANUARY: 1, FEBRUARY: 2, MARCH: 3, APRIL: 4, MAY: 5, JUNE: 6,
    JULY: 7, AUGUST: 8, SEPTEMBER: 9, OCTOBER: 10, NOVEMBER: 11, DECEMBER: 12,
  };
  const staffByName = new Map(staffRows.map((staff, index) => [normalizeStaffName(staff.name), index]));

  rows.forEach((row, titleIndex) => {
    const title = String(row.find((cell) => /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i.test(String(cell || "").trim())) || "").trim();
    const titleMatch = title.match(/^([A-Z]+)\s+(\d{4})$/i);
    if (!titleMatch) return;
    const month = monthNames[titleMatch[1].toUpperCase()];
    const year = Number(titleMatch[2]);
    if (!month || year < YEAR) return;
    const key = `${year}-${String(month).padStart(2, "0")}`;
    const dateHeaderRow = rows[titleIndex + 1] || [];
    const dateLabels = [];
    const dateColumns = [];
    for (let columnIndex = 7, expectedDay = 1; columnIndex < dateHeaderRow.length; columnIndex += 1, expectedDay += 1) {
      const sheetDay = Number(String(dateHeaderRow[columnIndex] || "").trim());
      if (sheetDay !== expectedDay) break;
      dateLabels.push(sheetDay);
      dateColumns.push(columnIndex);
    }
    const labeledDays = dateLabels.length;
    const days = labeledDays || daysInMonth(year, month);
    const sheetRows = staffRows.map(() => Array(days).fill("."));
    const normalizedDateLabels = Array.from({ length: days }, (_, index) => dateLabels[index] || index + 1);
    const weekdayRow = rows[titleIndex + 2] || [];
    const sheetWeekdays = Array(days).fill("");
    for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
      const columnIndex = dateColumns[dayIndex];
      if (columnIndex !== undefined) sheetWeekdays[dayIndex] = String(weekdayRow[columnIndex] || "").trim();
    }

    for (let rowIndex = titleIndex + 3; rowIndex < rows.length; rowIndex += 1) {
      const sheetRow = rows[rowIndex];
      const number = /^\d+$/.test(String(sheetRow[1] || "").trim());
      const staffIndex = staffByName.get(normalizeStaffName(sheetRow[2]));
      if (!number || staffIndex === undefined) {
        if (staffIndex === undefined && sheetRow[2]) continue;
        break;
      }
      for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
        const columnIndex = dateColumns[dayIndex];
        sheetRows[staffIndex][dayIndex] = normalizeSheetAttendance(
          columnIndex === undefined ? "" : sheetRow[columnIndex],
        );
      }
    }
    result[key] = {
      year,
      month,
      days,
      dateLabels: normalizedDateLabels,
      weekdays: sheetWeekdays,
      names: staffRows.map((staff) => staff.name),
      rows: sheetRows,
    };
  });
  return { attendance: result, source };
}

function getAttendanceSheetWriteConfig() {
  const endpoint = (process.env.GOOGLE_APPS_SCRIPT_URL || "").trim();
  const token = (process.env.GOOGLE_APPS_SCRIPT_TOKEN || "").trim();
  if (!endpoint && !token) {
    return { configured: false, error: "Google Sheets write-back is not configured." };
  }
  if (!endpoint || !token) {
    return {
      configured: false,
      error: "Set both GOOGLE_APPS_SCRIPT_URL and GOOGLE_APPS_SCRIPT_TOKEN.",
    };
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:") {
      return { configured: false, error: "Google Apps Script URL must use HTTPS." };
    }
  } catch (error) {
    return { configured: false, error: "GOOGLE_APPS_SCRIPT_URL must be a valid URL." };
  }
  return { configured: true, endpoint, token };
}

async function writeAttendanceToSheet(changes) {
  const config = getAttendanceSheetWriteConfig();
  if (!config.configured) {
    return { sheetSynced: false, sheetError: config.error };
  }
  if (!changes.length) return { sheetSynced: true };

  try {
    const staffIndexes = Array.from(new Set(changes.map((change) => change.staffIndex)));
    const staffRows = await db.collection("staff")
      .find({ staffIndex: { $in: staffIndexes } })
      .toArray();
    const staffByIndex = new Map(staffRows.map((staff) => [staff.staffIndex, staff]));
    const updates = changes.map((change) => {
      const staff = staffByIndex.get(change.staffIndex);
      if (!staff) throw new Error(`Staff member ${change.staffIndex + 1} was not found.`);
      return {
        year: change.year,
        month: change.month,
        day: change.dayIndex + 1,
        staffName: staff.name,
        value: change.value,
      };
    });
    const response = await fetch(config.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: config.token, updates }),
    });
    const resultText = await response.text();
    let result;
    try {
      result = JSON.parse(resultText);
    } catch (error) {
      throw new Error("Google Apps Script returned an invalid response.");
    }
    if (!response.ok || !result.ok) {
      throw new Error(result.error || `Google Apps Script returned HTTP ${response.status}.`);
    }
    return { sheetSynced: true };
  } catch (error) {
    return { sheetSynced: false, sheetError: error.message };
  }
}

// ---------- data operations ----------

async function syncData() {
  const [staffRows, leaveRows, entitlementRows, attendanceRows, logRows] = await Promise.all([
    db.collection("staff").find().sort({ staffIndex: 1 }).toArray(),
    db.collection("leave_taken").find().toArray(),
    db.collection("leave_entitlement").find().toArray(),
    db.collection("attendance").find().sort({ year: 1, month: 1, staffIndex: 1, day: 1 }).toArray(),
    db.collection("checkin_log").find().sort({ _id: -1 }).toArray(),
  ]);

  const leave = {};
  LEAVE_YEARS.forEach((year) => {
    leave[year] = staffRows.map((row) => ({
      name: row.name,
      annual: Number(row.annualLeave),
      months: Array(12).fill(0),
    }));
  });
  entitlementRows.forEach((row) => {
    if (leave[row.leaveYear] && leave[row.leaveYear][row.staffIndex]) {
      leave[row.leaveYear][row.staffIndex].annual = Number(row.annualLeave);
    }
  });
  leaveRows.forEach((row) => {
    if (leave[row.leaveYear] && leave[row.leaveYear][row.staffIndex]) {
      leave[row.leaveYear][row.staffIndex].months[row.month - 1] = Number(row.days);
    }
  });

  const attendance = {};
  const attendanceByCell = new Map();
  attendanceRows.forEach((row) => {
    const year = row.year || YEAR;
    const key = year + "-" + String(row.month).padStart(2, "0");
    attendanceByCell.set(`${year}-${row.month}-${row.staffIndex}-${row.day}`, row);
    const monthData = attendance[key] || (attendance[key] = {
      year,
      month: row.month,
      days: daysInMonth(year, row.month),
      names: staffRows.map((s) => s.name),
      rows: staffRows.map(() => Array(daysInMonth(year, row.month)).fill(".")),
    });
    if (monthData.rows[row.staffIndex] && row.day < monthData.days) {
      monthData.rows[row.staffIndex][row.day] = row.value;
    }
  });
  let sheetSource = "unavailable";
  let sheetWriteback = null;
  let sheetImport;
  try {
    sheetImport = await fetchSheetAttendance(staffRows);
    sheetSource = sheetImport.source;
  } catch (error) {
    console.warn("Google Sheet attendance import unavailable:", error.message);
  }
  if (sheetImport) {
    const pendingSheetWrites = [];
    const databaseUpdates = [];
    Object.values(sheetImport.attendance).forEach((monthData) => {
      const key = monthData.year + "-" + String(monthData.month).padStart(2, "0");
      const databaseMonth = attendance[key];
      monthData.rows.forEach((row, staffIndex) => {
        row.forEach((value, dayIndex) => {
          const recordKey = `${monthData.year}-${monthData.month}-${staffIndex}-${dayIndex}`;
          const databaseRow = attendanceByCell.get(recordKey);

          if (sheetSource !== "Google Sheet") {
            if (databaseRow && databaseRow.value !== ".") row[dayIndex] = databaseRow.value;
            else if (value === "." && databaseMonth && databaseMonth.rows[staffIndex]) {
              row[dayIndex] = databaseMonth.rows[staffIndex][dayIndex] || ".";
            }
            return;
          }

          if (databaseRow &&
              (databaseRow.syncOrigin === "database" || databaseRow.syncOrigin === "website")) {
            if (databaseRow.value === value) {
              databaseUpdates.push({
                updateOne: {
                  filter: {
                    year: monthData.year,
                    month: monthData.month,
                    staffIndex,
                    day: dayIndex,
                  },
                  update: { $unset: { syncOrigin: "" } },
                },
              });
            } else {
              row[dayIndex] = databaseRow.value;
              pendingSheetWrites.push({
                year: monthData.year,
                month: monthData.month,
                staffIndex,
                dayIndex,
                value: databaseRow.value,
              });
            }
            return;
          }

          if (value !== ".") {
            if (!databaseRow || databaseRow.value !== value) {
              const document = {
                year: monthData.year,
                month: monthData.month,
                staffIndex,
                day: dayIndex,
                value,
                syncOrigin: "sheet",
                updatedAt: new Date(),
              };
              databaseUpdates.push({
                updateOne: {
                  filter: { year: monthData.year, month: monthData.month, staffIndex, day: dayIndex },
                  update: { $set: document },
                  upsert: true,
                },
              });
              attendanceByCell.set(recordKey, document);
            }
          } else if (databaseRow && databaseRow.value !== ".") {
            row[dayIndex] = databaseRow.value;
            pendingSheetWrites.push({
              year: monthData.year,
              month: monthData.month,
              staffIndex,
              dayIndex,
              value: databaseRow.value,
            });
          }
        });
      });
      attendance[key] = monthData;
    });
    if (databaseUpdates.length) {
      await db.collection("attendance").bulkWrite(databaseUpdates);
    }
    if (sheetSource === "Google Sheet") {
      sheetWriteback = await writeAttendanceToSheet(pendingSheetWrites);
    }
  }

  return {
    attendance,
    sheetSource,
    sheetWriteback,
    leave,
    log: logRows.map((row) => ({
      i: row.staffIndex,
      date: row.logDate,
      ci: row.checkin,
      late: row.minutesLate,
      d: Number(row.deducted),
    })),
  };
}

async function writeAttendance(body) {
  const { month, staffIndex, dayIndex, value } = body;
  const year = body.year === undefined ? YEAR : body.year;
  if (!validAttendanceYear(year) || !validMonth(month) || !validStaffIndex(staffIndex) ||
      !Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= daysInMonth(year, month) ||
      !validAttendanceValue(value)) {
    throw httpError("Invalid attendance update.", 400);
  }
  await db.collection("attendance").updateOne(
    { year, month, staffIndex, day: dayIndex },
    { $set: { value, syncOrigin: "website", updatedAt: new Date() } },
    { upsert: true },
  );
  const sheetWriteback = await writeAttendanceToSheet([
    { year, month, staffIndex, dayIndex, value },
  ]);
  return { ok: true, ...sheetWriteback };
}

async function writeAttendanceBatch(body) {
  const { month, values } = body;
  const year = body.year === undefined ? YEAR : body.year;
  if (!validAttendanceYear(year) || !validMonth(month) || !Array.isArray(values) ||
      values.length !== staffCount ||
      values.some((row) => !Array.isArray(row) || row.length > daysInMonth(year, month))) {
    throw httpError("Invalid attendance reset.", 400);
  }
  const operations = [];
  values.forEach((staffValues, staffIndex) => {
    staffValues.forEach((value, dayIndex) => {
      if (!validAttendanceValue(value)) throw httpError("Invalid attendance value.", 400);
      operations.push({
        updateOne: {
          filter: { year, month, staffIndex, day: dayIndex },
          update: { $set: { value, syncOrigin: "website", updatedAt: new Date() } },
          upsert: true,
        },
      });
    });
  });
  if (operations.length) await db.collection("attendance").bulkWrite(operations);
  const changes = [];
  values.forEach((staffValues, staffIndex) => {
    staffValues.forEach((value, dayIndex) => {
      changes.push({ year, month, staffIndex, dayIndex, value });
    });
  });
  const sheetWriteback = await writeAttendanceToSheet(changes);
  return { ok: true, ...sheetWriteback };
}

async function writeLeave(body) {
  const { year, staffIndex, monthIndex, value } = body;
  if (!validLeaveYear(year) || !validStaffIndex(staffIndex) || !Number.isInteger(monthIndex) || monthIndex < 0 ||
      monthIndex > 11 || !validHalfDayValue(value)) {
    throw httpError("Invalid leave balance update.", 400);
  }
  const month = await db.collection("leave_taken").findOne(
    { staffIndex, leaveYear: year, month: monthIndex + 1 },
  );
  const annual = await getLeaveEntitlement(staffIndex, year);
  const total = await getLeaveTakenTotal(staffIndex, year);
  const proposedTotal = total - (Number(month && month.days) || 0) + value;
  if (proposedTotal > annual) {
    const name = await getLeaveStaffName(staffIndex);
    throw httpError(`${name} has reached the annual leave limit (${annual} days). Remaining balance cannot be below 0.`, 400);
  }
  await db.collection("leave_taken").updateOne(
    { staffIndex, leaveYear: year, month: monthIndex + 1 },
    { $set: { days: value } },
    { upsert: true },
  );
  return { ok: true };
}

async function writeLeaveBatch(body) {
  const { year, values } = body;
  if (!validLeaveYear(year) || !Array.isArray(values) || values.length !== staffCount * 12) {
    throw httpError("Invalid leave balance reset.", 400);
  }
  const totals = Array(staffCount).fill(0);
  const operations = values.map((entry) => {
    if (!entry || !validStaffIndex(entry.staffIndex) || !Number.isInteger(entry.monthIndex) ||
        entry.monthIndex < 0 || entry.monthIndex > 11 || !validHalfDayValue(entry.value)) {
      throw httpError("Invalid leave balance value.", 400);
    }
    totals[entry.staffIndex] += entry.value;
    return {
      updateOne: {
        filter: { staffIndex: entry.staffIndex, leaveYear: year, month: entry.monthIndex + 1 },
        update: { $set: { days: entry.value } },
        upsert: true,
      },
    };
  });
  for (let staffIndex = 0; staffIndex < staffCount; staffIndex += 1) {
    const annual = await getLeaveEntitlement(staffIndex, year);
    if (totals[staffIndex] > annual) {
      const name = await getLeaveStaffName(staffIndex);
      throw httpError(`${name} has reached the annual leave limit (${annual} days). Remaining balance cannot be below 0.`, 400);
    }
  }
  if (operations.length) await db.collection("leave_taken").bulkWrite(operations);
  return { ok: true };
}

async function writeCheckin(body) {
  const { staffIndex, date, checkin, late } = body;
  if (!validStaffIndex(staffIndex) || !validDate(date) || typeof checkin !== "string" ||
      !/^\d{2}:\d{2}$/.test(checkin) || Number(checkin.slice(0, 2)) > 23 ||
      Number(checkin.slice(3, 5)) > 59 || !Number.isInteger(late) || late < 0 || late > 1440) {
    throw httpError("Invalid check-in record.", 400);
  }
  const deduction = late < 1 ? 0 : late > 60 ? 2 : late > 30 ? 1 : 0.5;
  const year = Number(date.slice(0, 4));
  if (!validLeaveYear(year)) throw httpError("Check-in date must be in a supported leave year.", 400);
  const month = Number(date.slice(5, 7));
  if (deduction > 0) {
    const [annual, taken] = await Promise.all([
      getLeaveEntitlement(staffIndex, year),
      getLeaveTakenTotal(staffIndex, year),
    ]);
    if (taken + deduction > annual) {
      const name = await getLeaveStaffName(staffIndex);
      throw httpError(`${name} has reached the annual leave limit (${annual} days). No deduction was saved.`, 400);
    }
  }
  const session = client.startSession();
  let updatedLeave;
  try {
    await session.withTransaction(async () => {
      await db.collection("leave_taken").updateOne(
        { staffIndex, leaveYear: year, month },
        { $inc: { days: deduction }, $setOnInsert: { staffIndex, leaveYear: year, month } },
        { upsert: true, session },
      );
      await db.collection("checkin_log").insertOne({
        logDate: date,
        staffIndex,
        checkin,
        minutesLate: late,
        deducted: deduction,
      }, { session });
      const row = await db.collection("leave_taken").findOne(
        { staffIndex, leaveYear: year, month },
        { session, projection: { days: 1 } },
      );
      updatedLeave = Number(row.days);
    });
    return {
      ok: true,
      deduction,
      updatedLeave,
      logEntry: { i: staffIndex, date, ci: checkin, late, d: deduction },
    };
  } finally {
    await session.endSession();
  }
}

async function clearCheckins() {
  await db.collection("checkin_log").deleteMany({});
  return { ok: true };
}

// ---------- HTTP ----------

async function readJson(request) {
  if (request.body !== undefined) {
    if (typeof request.body !== "string" && !Buffer.isBuffer(request.body)) return request.body;
    try {
      return JSON.parse(String(request.body));
    } catch (error) {
      throw httpError("Request body must be valid JSON.", 400);
    }
  }
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 1024 * 1024) throw httpError("Request body is too large.", 413);
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    throw httpError("Request body must be valid JSON.", 400);
  }
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

async function serveStatic(response, pathname) {
  const requested = pathname === "/" ? "index.html" :
    pathname === "/login" ? "login.html" : decodeURIComponent(pathname.slice(1));
  if (!["index.html", "login.html", "Styles.css", "styles.css"].includes(requested)) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }
  const filename = path.join(ROOT, requested === "styles.css" ? "Styles.css" : requested);
  let contents;
  try {
    contents = await fs.promises.readFile(filename);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: "File not found." });
      return;
    }
    throw error;
  }
  response.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(filename)] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  response.end(contents);
}

async function handle(request, response) {
  const url = new URL(request.url, "http://" + HOST);
  if (url.pathname.startsWith("/api/")) {
    const requestHost = request.headers["x-forwarded-host"] || request.headers.host || HOST + ":" + PORT;
    const requestProtocol = request.headers["x-forwarded-proto"] || "http";
    const expectedOrigin = String(requestProtocol).split(",")[0].trim() + "://" +
      String(requestHost).split(",")[0].trim();
    if (request.headers.origin && request.headers.origin !== expectedOrigin) {
      sendJson(response, 403, { error: "Cross-origin requests are not allowed." });
      return;
    }
    await ensureReady();
    const route = request.method + " " + url.pathname;
    const handlers = {
      "GET /api/session": async () => {
        const user = await authenticate(request);
        return user ? { authenticated: true, email: user.email } : { authenticated: false };
      },
      "POST /api/login": async () => loginAccount(await readJson(request), response),
      "POST /api/register": async () => registerAccount(await readJson(request), response),
      "POST /api/logout": async () => logoutAccount(request, response),
      "GET /api/sync": () => syncData(),
      "PUT /api/attendance": async () => writeAttendance(await readJson(request)),
      "PUT /api/attendance/batch": async () => writeAttendanceBatch(await readJson(request)),
      "PUT /api/leave": async () => writeLeave(await readJson(request)),
      "PUT /api/leave/batch": async () => writeLeaveBatch(await readJson(request)),
      "POST /api/checkins": async () => writeCheckin(await readJson(request)),
      "DELETE /api/checkins": () => clearCheckins(),
    };
    if (!handlers[route]) {
      sendJson(response, 404, { error: "API route not found." });
      return;
    }
    const publicRoutes = new Set([
      "GET /api/session",
      "POST /api/login",
      "POST /api/register",
      "POST /api/logout",
    ]);
    if (!publicRoutes.has(route) && !(await authenticate(request))) {
      sendJson(response, 401, { error: "Sign in is required." });
      return;
    }
    sendJson(response, 200, await handlers[route]());
    return;
  }
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }
  const requested = url.pathname === "/" ? "index.html" :
    url.pathname === "/login" ? "login.html" : decodeURIComponent(url.pathname.slice(1));
  if (requested === "index.html") {
    try {
      await ensureReady();
    } catch (error) {
      console.error("Could not verify session before serving the app:", error.message);
      response.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (!(await authenticate(request))) {
      response.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
      response.end();
      return;
    }
  }
  await serveStatic(response, url.pathname);
}

async function main() {
  try {
    await ensureReady();
    const config = getDatabaseConfig();
    console.log("Connected to MongoDB database \"" + config.database + "\".");
  } catch (error) {
    console.error(error.message);
    console.error("The page will still open; it will keep retrying MongoDB on each request.");
  }
  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      const status = error.statusCode || 500;
      if (status >= 500) console.error("Request failed:", error.message);
      sendJson(response, status, { error: status >= 500 && status !== 503 ? "Database request failed: " + error.message : error.message });
    });
  });
  server.listen(PORT, HOST, () => {
    console.log("CG Staff Check-In running at http://" + HOST + ":" + PORT);
  });
  const shutdown = () => {
    server.close((error) => {
      if (error) {
        console.error("Could not close the HTTP server:", error.message);
        process.exitCode = 1;
      }
      disconnectFromMongoDB().catch((closeError) => {
        console.error("Could not close the MongoDB connection:", closeError.message);
        process.exitCode = 1;
      });
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

module.exports = handle;

if (require.main === module) main();
