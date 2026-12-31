function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const year = String(date.getFullYear()).padStart(4, "0");
  const day = `${year}/${twoDigits(date.getMonth() + 1)}/${twoDigits(date.getDate())}`;
  const time = `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
  return `${day} ${time}`;
}
