/**
 * Names a button after its row as well as its own text: "Unblock Casey Doe", not
 * one more "Unblock". `nameId` is the id of the element that shows the row's name.
 */
export function rowAction(nameId: string, action: string) {
  const id = `${nameId}-${action}`;
  return { id, "aria-labelledby": `${id} ${nameId}` };
}
