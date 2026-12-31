/**
 * Free Google Sheets Sync Webhook for Warpbay Organizer Intel ($0, Zero OAuth!)
 *
 * Setup (takes 60 seconds):
 * 1. Open your Google Sheet -> Extensions -> Apps Script
 * 2. Paste this entire script and click Save
 * 3. (Recommended) Project Settings -> Script Properties -> add:
 *      Name:  WARPBAY_SECRET
 *      Value: <your random shared secret>
 *    (Paste the same secret in WarpBay -> Admin console -> Google Sheets Secret.)
 *    Note: Google Apps Script doPost(e) does not expose custom HTTP headers, so
 *    /api/sheets-push accepts X-WarpBay-Secret and forwards it in the JSON body.
 * 4. Click Deploy -> New deployment -> Web app
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Copy the Web App URL and paste it in WarpBay -> Admin console -> Google Sheets Push URL
 */

function constantTimeEqual(a, b) {
  a = String(a || "");
  b = String(b || "");
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    var expectedSecret = PropertiesService.getScriptProperties().getProperty("WARPBAY_SECRET");

    // Backward-compatible: enforced whenever WARPBAY_SECRET is configured in Script Properties.
    if (expectedSecret && expectedSecret.trim()) {
      if (!constantTimeEqual(payload.secret || "", expectedSecret.trim())) {
        return ContentService
          .createTextOutput(JSON.stringify({ ok: false, error: "Unauthorized webhook secret" }))
          .setMimeType(ContentService.MimeType.JSON);
      }
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetName = String(payload.sheetName || "Warpbay Ranked").slice(0, 80);
    var sheet = ss.getSheetByName(sheetName) || ss.insertSheet(sheetName);
    var values = payload.values || [];

    if (!Array.isArray(values) || values.length === 0) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, error: "No rows supplied" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // Partition mode writes deterministic ranges so retries overwrite the same cells.
    // Legacy requests without partitionIndex keep their original replace-all behavior.
    if (Number.isInteger(payload.partitionIndex) && payload.partitionIndex >= 0 &&
        Number.isInteger(payload.partitionSize) && payload.partitionSize > 0 && payload.jobId) {
      sheet.getRange(1, 1, 1, values[0].length).setValues([values[0]]);
      if (values.length > 1) {
        var startRow = 2 + payload.partitionIndex * payload.partitionSize;
        sheet.getRange(startRow, 1, values.length - 1, values[0].length).setValues(values.slice(1));
      }
    } else {
      sheet.clearContents();
      sheet.getRange(1, 1, values.length, values[0].length).setValues(values);
    }
    sheet.setFrozenRows(1);

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, rows: Math.max(0, values.length - 1) }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
