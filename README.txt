CG Staff Check-In & Attendance — MongoDB Atlas version

This is the MongoDB version of the application. The nested MySQL copy from the
original archive has been excluded to avoid deploying the wrong database version.

LOCAL SETUP
1. Install Node.js 18 or newer.
2. Create a MongoDB Atlas cluster and database user.
3. In Atlas Network Access, allow the IP address used by your app. For initial
   testing you may temporarily allow 0.0.0.0/0; restrict this for production.
4. Copy .env.example to .env and set MONGODB_URI to the connection string from
   Atlas. URL-encode special characters in the database user's password.
5. Run: npm install
6. Run: npm start
7. Open http://127.0.0.1:3000

VERCEL DEPLOYMENT
1. Import this project into Vercel. Set Root Directory to the directory that
   contains package.json, server.js, index.js, and vercel.json (normally .).
2. In Vercel > Project > Settings > Environment Variables, add:
     MONGODB_URI       = your complete MongoDB Atlas connection string
     MONGODB_DATABASE  = cg_checkin
   Add the variables to Production (and Preview if you use preview deployments).
3. Save, then redeploy the latest deployment. Environment variables are not
   automatically copied from your local .env file to Vercel.
4. In Atlas > Security > Network Access, permit connections from your Vercel
   deployment. For initial troubleshooting, 0.0.0.0/0 can confirm whether the
   allowlist is the issue, but it is less restrictive and should be reviewed
   before production.

TWO-WAY ATTENDANCE SYNC
1. The website keeps MongoDB as the primary store. It imports attendance edits
   from the live Google Sheet when syncing, and the website's attendance edits
   are written to MongoDB first.
2. To also write website edits back to the sheet, open Google Apps Script and
   create a project with the contents of attendance-sheet-bridge.gs. The Google
   account deploying the script must have edit access to the attendance sheet.
3. In Apps Script Project Settings, add a Script Property named
   ATTENDANCE_SYNC_TOKEN with a long random value. Do not put this token in the
   source code or share it in chat.
4. Deploy the script as a Web app, executing as your account. Set access to
   Anyone; the script checks the shared token before accepting writes.
5. Add these environment variables to Vercel (and to .env for local use):
     GOOGLE_APPS_SCRIPT_URL    = the deployed Web app URL
     GOOGLE_APPS_SCRIPT_TOKEN  = the same value as ATTENDANCE_SYNC_TOKEN
   Redeploy Vercel after setting the variables.
6. Use “Sync both ways” in the website. Sheet edits are picked up during sync
   (the app also syncs every minute while open). If write-back is not configured
   or fails, the attendance remains saved in MongoDB and the page reports it.

IMPORTANT
- The server reads process.env.MONGODB_URI (or MONGODB_ATLAS_URI).
- Do not name the Vercel variable MONGO_URI or MYSQL_URL.
- Never commit or upload your real .env file or database password.
- The CSV is a read-only fallback; ongoing two-way sync uses the Google Sheet.
- The app creates its collections, indexes, and initial data on first use.
- The default database name is cg_checkin.
- Monthly attendance keeps a separate year and month; existing month-only
  attendance records are migrated to 2026 during database initialization.
- The attendance selector keeps saved months and automatically offers months
  through June of the current or next year.
- Existing MySQL records are not automatically imported into MongoDB.

VERCEL ROOT FILES
- index.js: Vercel serverless entry point
- server.js: application and MongoDB connection
- vercel.json: routing configuration
- seed.js: initial staff and attendance data
