const SPREADSHEET_ID = "1R1irF7KGxeoJiWrWFQ_AAJA8aXKfz-tXe-6o2iDN9is";
const SHEET_ID = 170293863;
const DAY_COLUMN_START = 7;

function doPost(event) {
  try {
    const payload = JSON.parse(event.postData.contents || "{}");
    const expectedToken = PropertiesService.getScriptProperties()
      .getProperty("ATTENDANCE_SYNC_TOKEN");
    if (!expectedToken || payload.token !== expectedToken) {
      return jsonResponse({ ok: false, error: "Unauthorized." });
    }
    if (!Array.isArray(payload.updates) || payload.updates.length > 500) {
      return jsonResponse({ ok: false, error: "Invalid attendance updates." });
    }

    const spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = spreadsheet.getSheets()
      .find((candidate) => candidate.getSheetId() === SHEET_ID);
    if (!sheet) return jsonResponse({ ok: false, error: "Attendance sheet was not found." });

    const rows = sheet.getDataRange().getDisplayValues();
    const pending = new Map();
    payload.updates.forEach((update) => {
      if (!update || !Number.isInteger(update.year) || update.year < 2026 ||
          !Number.isInteger(update.month) || update.month < 1 || update.month > 12 ||
          !Number.isInteger(update.day) || update.day < 1 || update.day > 31 ||
          typeof update.staffName !== "string") {
        throw new Error("Invalid attendance update.");
      }

      const monthName = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
      ][update.month - 1];
      const title = monthName + " " + update.year;
      const titleRow = rows.findIndex((row) =>
        row.some((cell) => String(cell).trim().toLowerCase() === title.toLowerCase()),
      );
      if (titleRow < 0) throw new Error(title + " was not found in the sheet.");

      const header = rows[titleRow + 1] || [];
      let column = -1;
      for (let index = DAY_COLUMN_START; index < header.length; index += 1) {
        if (Number(String(header[index]).trim()) === update.day) {
          column = index;
          break;
        }
      }
      if (column < 0) throw new Error("Day " + update.day + " was not found for " + title + ".");

      const normalizedName = normalizeStaffName(update.staffName);
      let staffRow = -1;
      for (let index = titleRow + 3; index < rows.length; index += 1) {
        const row = rows[index];
        if (/^\d+$/.test(String(row[1] || "").trim()) &&
            normalizeStaffName(row[2]) === normalizedName) {
          staffRow = index;
          break;
        }
      }
      if (staffRow < 0) throw new Error(update.staffName + " was not found for " + title + ".");

      const groupKey = titleRow + ":" + staffRow;
      let group = pending.get(groupKey);
      if (!group) {
        group = { row: staffRow + 1, columns: new Map() };
        pending.set(groupKey, group);
      }
      group.columns.set(column + 1, sheetValue(update.value));
    });

    pending.forEach((group) => {
      const columns = Array.from(group.columns.keys()).sort((a, b) => a - b);
      const firstColumn = columns[0];
      const lastColumn = columns[columns.length - 1];
      const range = sheet.getRange(group.row, firstColumn, 1, lastColumn - firstColumn + 1);
      const values = range.getValues()[0];
      group.columns.forEach((value, column) => {
        values[column - firstColumn] = value;
      });
      range.setValues([values]);
    });
    SpreadsheetApp.flush();
    return jsonResponse({ ok: true });
  } catch (error) {
    return jsonResponse({ ok: false, error: error.message });
  }
}

function normalizeStaffName(name) {
  return String(name || "").replace(/[\s.]/g, "").toUpperCase();
}

function sheetValue(value) {
  const codes = {
    ".": "",
    A: "***",
    H: "H",
    P: "*PH*",
    W: "*WFH*",
    O: "OT",
    U: "**",
    N: "N",
  };
  if (Object.prototype.hasOwnProperty.call(codes, value)) return codes[value];
  if (/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(String(value))) return value;
  throw new Error("Invalid attendance value.");
}

function jsonResponse(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}
