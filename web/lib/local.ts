// sf local (local/ in session-foundry) runs this app on one computer's sessions,
// with a database in sf itself where a Supabase project would be. There is one
// person and one machine, and no sign-in, so what is about more than that stays out.
// Its address is only known when it starts, so it comes from there, not from the build.

export const LOCAL_URL = process.env.SF_LOCAL_URL;
export const LOCAL_KEY = process.env.SF_LOCAL_KEY;
export const LOCAL = Boolean(LOCAL_URL);
