import { google } from "googleapis";

/**
 * Send a plain-text email via the Gmail API using the service account.
 * The service account needs domain-wide delegation with the Gmail send
 * scope, OR you can swap this out for SendGrid / SMTP if that's easier.
 *
 * For simplicity, this implementation uses a raw RFC 822 message.
 */
export async function sendEmail({ to, from, subject, body }) {
  // If you don't have domain-wide delegation set up, log instead of sending.
  // You can replace this with a direct SendGrid/SMTP call later.
  if (!process.env.GMAIL_IMPERSONATE_USER) {
    console.log(
      `[notify] (Gmail not configured) Would send to ${to}: ${subject}`
    );
    console.log(body);
    return;
  }

  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/gmail.send"],
    clientOptions: {
      subject: process.env.GMAIL_IMPERSONATE_USER,
    },
  });

  const gmail = google.gmail({ version: "v1", auth });

  const raw = Buffer.from(
    `From: ${from}\r\n` +
      `To: ${to}\r\n` +
      `Subject: ${subject}\r\n` +
      `Content-Type: text/plain; charset=UTF-8\r\n\r\n` +
      body
  )
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  await gmail.users.messages.send({
    userId: "me",
    requestBody: { raw },
  });

  console.log(`[notify] Sent email: ${subject}`);
}
