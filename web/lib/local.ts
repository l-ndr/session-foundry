// The local provider (providers/local in session-foundry) runs this app on one computer's sessions, with a provider of its
// own on it. There is one person and one machine, and no sign-in, so what is about more than that stays out.
// Its address is only known when it starts, so it comes from there, not from the build.

export const LOCAL_URL = process.env.SF_LOCAL_URL;
export const LOCAL = Boolean(LOCAL_URL);
