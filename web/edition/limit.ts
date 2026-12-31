// How often one visitor may try to sign in. The app on a person's own computer has one visitor, and their provider
// counts tries too; sessionfoundry.ai has everyone, so its own copy counts.

export const mayTry = async (_: Headers) => true;
