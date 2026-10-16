import { z } from "zod";

/**
 * An uploaded file input. `instanceof File` keeps the runtime's own File type
 * and refuses non-file values; the contract generator registers this exact
 * schema as a binary multipart part for the OpenAPI encoding.
 */
export const uploadedFile = z.instanceof(File);
