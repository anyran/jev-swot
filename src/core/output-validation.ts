/** The JSON Schema subset used by the model tasks. Validate locally even when
 * a provider accepts json_schema but does not enforce it. */
export interface OutputSchema {
  type?: "object" | "array" | "string" | "boolean";
  enum?: unknown[];
  properties?: Record<string, OutputSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: OutputSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
}

export function validateOutput(value: unknown, schema: OutputSchema, path = "$", errors: string[] = []): string[] {
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} 必须是 ${schema.enum.join(" / ")}`);
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) { errors.push(`${path} 必须是 JSON 对象`); return errors; }
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!Object.hasOwn(record, key)) errors.push(`${path}.${key} 为必填字段`);
    for (const [key, field] of Object.entries(schema.properties ?? {})) if (Object.hasOwn(record, key)) validateOutput(record[key], field, `${path}.${key}`, errors);
    if (schema.additionalProperties === false) for (const key of Object.keys(record)) if (!Object.hasOwn(schema.properties ?? {}, key)) errors.push(`${path}.${key} 不是约定字段，请移除`);
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) { errors.push(`${path} 必须是数组`); return errors; }
    if (schema.minItems != null && value.length < schema.minItems) errors.push(`${path} 至少需要 ${schema.minItems} 项`);
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path} 最多允许 ${schema.maxItems} 项`);
    if (schema.items) value.forEach((item, index) => validateOutput(item, schema.items!, `${path}[${index}]`, errors));
  } else if (schema.type === "string") {
    if (typeof value !== "string") errors.push(`${path} 必须是字符串`);
    else if (schema.minLength != null && value.trim().length < schema.minLength) errors.push(`${path} 不能为空`);
  } else if (schema.type === "boolean" && typeof value !== "boolean") errors.push(`${path} 必须是布尔值 true / false`);
  return errors;
}
