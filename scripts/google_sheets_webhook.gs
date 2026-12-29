/**
 * Free Google Sheets Sync Webhook for Warpbay Organizer Intel ($0, Zero OAuth!)
 *
 * Setup (takes 60 seconds):
 * 1. Open your Google Sheet -> Extensions -> Apps Script
 * 2. Paste this entire script and click Save
 * 3. Click Deploy -> New deployment -> Web app
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 4. Copy the Web App URL and paste it in Warpbay -> Settings -> Google Sheets Webhook URL
 */

function doPost(e) {
  try {
    var payload = JSON.parse(e.postData.contents);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetName = payload.sheetName || "Warpbay Ranked";
    var sheet = ss.getSheetByName(sheetName) || ss.insertSheet(sheetName);
    var values = payload.values || [];

    sheet.clearContents();
    if (values.length > 0) {
      sheet.getRange(1, 1, values.length, values[0].length).setValues(values);
      sheet.setFrozenRows(1);
    }

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, rows: Math.max(0, values.length - 1) }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
