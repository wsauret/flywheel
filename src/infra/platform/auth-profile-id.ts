/** The id that `text` names. An auth profile id is always lowercase; the spelling a person chose is the profile's
 *  display name. Each place where an id enters the program, such as a file, an environment variable, a recorded fact,
 *  or a client's message, reads it through this function, so all other code compares ids exactly. */
export function authProfileId(text: string): string {
  return text.toLowerCase();
}
