"use client";

import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toCsv, type CsvCell } from "@/lib/csv";

/** Downloads the rows already on the page as a CSV file. For small tables; large ones export from the server. */
export function ExportCsvButton({ filename, headers, rows, label = "Export CSV" }: { filename: string; headers: string[]; rows: CsvCell[][]; label?: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={rows.length === 0}
      onClick={() => {
        const blob = new Blob(["﻿", toCsv(headers, rows)], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
      }}
    >
      <Download />
      {label}
    </Button>
  );
}
