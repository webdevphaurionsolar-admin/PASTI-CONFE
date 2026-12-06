// Public configuration. The anon/publishable key is MEANT to be public:
// Row Level Security and the Edge Functions protect the data.
// NEVER put the service-role key, Gmail password or any secret here.
window.APP_CONFIG = {
  SUPABASE_URL: "https://YOUR-PROJECT-REF.supabase.co",
  SUPABASE_ANON_KEY: "YOUR-ANON-OR-PUBLISHABLE-KEY",
  ROOM_NAME: "Conference Room",
  SYSTEM_NAME: "Conference Room Reservation System",
  OPEN_HOUR: 7,        // must match submit_reservation() in the SQL (07:00)
  CLOSE_HOUR: 19,      // must match submit_reservation() in the SQL (19:00)
  SLOT_MINUTES: 30,
  REFRESH_SECONDS: 30, // public schedule auto-refresh
};
