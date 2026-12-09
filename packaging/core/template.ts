import { writeFile } from "node:fs/promises";

import ejs from "ejs";

export function renderTemplate(templatePath: string, data: object): Promise<string> {
  return new Promise((resolve, reject) => {
    ejs.renderFile(templatePath, data, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

export async function writeTemplate(
  dest: string,
  templatePath: string,
  data: object
): Promise<void> {
  await writeFile(dest, await renderTemplate(templatePath, data), { encoding: "utf-8" });
}
