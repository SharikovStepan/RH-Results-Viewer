import { Redis } from "@upstash/redis";

const redis = Redis.fromEnv();

const RATE_LIMIT = 10;
const WINDOW_SEC = 60;
const HOURS = 6;
const STOP_LIVE_TIME = HOURS * 60 * 60 * 1000;

// сколько живёт скелет между запросами (сек)
const SKELETON_TTL = 300;

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    setCorsHeaders(res);
    return res.status(204).end();
  }

  setCorsHeaders(res);

  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  try {
    // 1) Rate limiting по IP
    const userIP = req.headers["x-forwarded-for"] || req.socket.remoteAddress;
    const rateKey = `rate_limit:${userIP}`;
    const cnt = await redis.incr(rateKey);
    if (cnt === 1) {
      await redis.expire(rateKey, WINDOW_SEC);
    }
    if (cnt > RATE_LIMIT) {
      return res
        .status(429)
        .json({ status: "error", message: `Too many requests (${RATE_LIMIT}/min)` });
    }

    const body = req.body;

    if (!body.uuid) {
      return res.status(400).json({ status: "error", message: "event_uuid is required" });
    }

    // --- Шаг 1: пришёл скелет (всё, кроме results) ---
    if (body.stage === "meta") {
      if (!body.data) {
        return res.status(400).json({ status: "error", message: "data is required" });
      }

      // Проверим, что для этого uuid ещё нет финальных данных или key совпадает
      const existing = await redis.get(body.uuid);
      let parsedExisting = null;
      if (existing) {
        try {
          parsedExisting =
            typeof existing === "string" ? JSON.parse(existing) : existing;
        } catch {
          return res.status(400).json({ message: "Corrupted data in db" });
        }
        if (parsedExisting.key !== body.key) {
          return res.status(403).json({ success: false, message: "Wrong key!" });
        }
      }

      const skeleton = {
        uuid: body.uuid,
        key: body.key,
        isFinished: !!body.isFinished,
        data: body.data, // без results
      };

      await redis.set(`skeleton:${body.uuid}`, JSON.stringify(skeleton), {
        ex: SKELETON_TTL,
      });

      return res.status(200).json({
        status: "success",
        message: "meta saved, waiting for results",
      });
    }

    // --- Шаг 2: пришли только results ---
    if (body.stage === "results") {
      if (!Array.isArray(body.results)) {
        return res
          .status(400)
          .json({ status: "error", message: "results must be an array" });
      }

      const skeletonRaw = await redis.get(`skeleton:${body.uuid}`);
      if (!skeletonRaw) {
        return res.status(410).json({
          status: "error",
          message: "meta not found or expired, send meta first",
        });
      }

      let skeleton;
      try {
        skeleton =
          typeof skeletonRaw === "string" ? JSON.parse(skeletonRaw) : skeletonRaw;
      } catch {
        return res.status(400).json({ message: "Corrupted skeleton in db" });
      }

      if (skeleton.key !== body.key) {
        return res.status(403).json({ success: false, message: "Wrong key!" });
      }

      // Собираем финальный body в той же форме, что и раньше
      const fullBody = {
        uuid: skeleton.uuid,
        key: skeleton.key,
        isFinished: !!body.isFinished,
        data: {
          ...skeleton.data,
          results: body.results,
        },
      };

      // --- Дальше — существующая логика ---
      const redisResponse = await redis.get(fullBody.uuid);
      let parsedPrevFile;

      if (redisResponse) {
        try {
          parsedPrevFile =
            typeof redisResponse === "string"
              ? JSON.parse(redisResponse)
              : redisResponse;
        } catch {
          return res.status(400).json({ message: "Corrupted data in db" });
        }

        if (parsedPrevFile.key != fullBody.key) {
          return res.status(403).json({ success: false, message: "Wrong key!" });
        }

        if (fullBody.isFinished == true) {
          parsedPrevFile.isFinished = true;
          await redis.set(fullBody.uuid, JSON.stringify(parsedPrevFile));
          await updateFILES(parsedPrevFile.data, fullBody.uuid, true);

          await redis.del(`skeleton:${fullBody.uuid}`);

          return res.status(200).json({
            status: "success",
            message: "finished success",
          });
        }

        if (Date.now() - parsedPrevFile.data.lastUpdate > STOP_LIVE_TIME) {
          return res.status(410).json({
            status: "error",
            message: "Too long without updates",
            status_code: 410,
            time: HOURS,
          });
        }
      }

      await redis.set(fullBody.uuid, JSON.stringify(fullBody));
      console.log("body.data", fullBody.data);

      await updateFILES(fullBody.data, fullBody.uuid, false);

      // чистим скелет — он больше не нужен
      await redis.del(`skeleton:${fullBody.uuid}`);

      return res.status(200).json({
        status: "success",
        message: "results export SUCCESSFUL!",
      });
    }

    // --- Обратная совместимость: старый формат (всё в одном запросе) ---
    if (!body.stage) {
      const redisResponse = await redis.get(body.uuid);
      let parsedPrevFile;

      if (redisResponse) {
        try {
          parsedPrevFile =
            typeof redisResponse === "string"
              ? JSON.parse(redisResponse)
              : redisResponse;
        } catch {
          return res.status(400).json({ message: "Corrupted data in db" });
        }
        if (parsedPrevFile.key != body.key) {
          return res.status(403).json({ success: false, message: "Wrong key!" });
        }

        if (body.isFinished == true) {
          parsedPrevFile.isFinished = true;
          await redis.set(body.uuid, JSON.stringify(parsedPrevFile));
          await updateFILES(parsedPrevFile.data, body.uuid, true);
          return res
            .status(200)
            .json({ status: "success", message: "finished success" });
        }

        if (Date.now() - parsedPrevFile.data.lastUpdate > STOP_LIVE_TIME) {
          return res.status(410).json({
            status: "error",
            message: "Too long without updates",
            status_code: 410,
            time: HOURS,
          });
        }
      }

      await redis.set(body.uuid, JSON.stringify(body));
      console.log("body.data", body.data);
      await updateFILES(body.data, body.uuid, false);

      return res.status(200).json({
        status: "success",
        message: "results export SUCCESSFUL!",
      });
    }

    return res
      .status(400)
      .json({ status: "error", message: "unknown stage" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ status: "error", message: err.message });
  }
}

async function updateFILES(resData, fileUuid, isFinished) {
  const filesRaw = await redis.get("FILES");
  let filesList = Array.isArray(filesRaw) ? filesRaw : [];

  const meta = {
    eventName: resData.eventName || "Без названия",
    lastUpdate: resData.lastUpdate,
    isFinished,
    eventStart: getEventStartTime(resData.results),
  };

  filesList = filesList.filter((entry) => entry.uuid !== fileUuid);
  filesList.push({ uuid: fileUuid, meta });
  await redis.set("FILES", filesList);
}

function getEventStartTime(data) {
  if (!data || !data.heats) return null;

  const heatKeys = Object.keys(data.heats).sort((a, b) => Number(a) - Number(b));
  if (heatKeys.length === 0) return null;

  const firstHeat = data.heats[heatKeys[0]];
  if (!firstHeat.rounds || firstHeat.rounds.length === 0) return null;

  const firstRound = firstHeat.rounds[0];
  return firstRound.start_time_formatted || null;
}


//old work, but large LIMIT
// import { Redis } from "@upstash/redis";

// // Клиент автоматически подхватит из process.env:
// //   UPSTASH_REDIS_REST_URL
// //   UPSTASH_REDIS_REST_TOKEN
// const redis = Redis.fromEnv();

// const RATE_LIMIT = 10;
// const WINDOW_SEC = 60;
// const HOURS = 6
// const STOP_LIVE_TIME = HOURS * 60 * 60 * 1000;

// function setCorsHeaders(res) {
//   res.setHeader("Access-Control-Allow-Origin", "*"); // или конкретный домен
//   res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
//   res.setHeader("Access-Control-Allow-Headers", "Content-Type");
//   // res.setHeader('Access-Control-Allow-Credentials', 'true');  // если нужны куки
// }

// export default async function handler(req, res) {
//   // 1) Pre‑flight запрос
//   if (req.method === "OPTIONS") {
//     setCorsHeaders(res);
//     return res.status(204).end(); // No Content
//   }

//   // 2) Для остальных запросов сразу вешаем CORS‑заголовки
//   setCorsHeaders(res);

//   if (req.method !== "POST") {
//     res.setHeader("Allow", ["POST"]);
//     return res.status(405).end(`Method ${req.method} Not Allowed`);
//   }

//   try {
//     // 1) Rate limiting по IP
//     const userIP = req.headers["x-forwarded-for"] || req.socket.remoteAddress;
//     const rateKey = `rate_limit:${userIP}`;
//     const cnt = await redis.incr(rateKey);
//     if (cnt === 1) {
//       await redis.expire(rateKey, WINDOW_SEC);
//     }
//     if (cnt > RATE_LIMIT) {
//       return res.status(429).json({ status: "error", message: `Too many requests (${RATE_LIMIT}/min)` });
//     }

//     // 2) Читаем тело запроса

//     const body = req.body;

//     if (!body.uuid) {
//       return res.status(400).json({ status: "error", message: "event_uuid is required" });
//     }

//     const redisResponse = await redis.get(body.uuid);
//     let parsedPrevFile;

//     if (redisResponse) {
//       try {
//         parsedPrevFile = typeof redisResponse === "string" ? JSON.parse(redisResponse) : redisResponse;
//       } catch (error) {
//         return res.status(400).json({ message: "Corrupted data in db" });
//       }
//       if (parsedPrevFile.key != body.key) {
//         return res.status(403).json({ success: false, message: "Wrong key!" });
//       }

//       //Если ивент завершен
//       if (body.isFinished == true) {
//         parsedPrevFile.isFinished = true;
//         await redis.set(body.uuid, JSON.stringify(parsedPrevFile));

//         await updateFILES(parsedPrevFile.data, body.uuid, true);

//         return res.status(200).json({
//           status: "success",
//           message: "finished success",
//         });
//       }

//       //Если не завершен, проверяем, не стар ли
//       if (Date.now() - parsedPrevFile.data.lastUpdate > STOP_LIVE_TIME) {
//         return res.status(410).json({
//           status: "error",
//           message: "Too long without updates",
//           status_code: 410,
//           time: HOURS,
//         });
//       }
//     }

//     // 3) Сохраняем данные, если они не завершены, не старые
//     await redis.set(body.uuid, JSON.stringify(body));

//     console.log("body.databody.data", body.data);

//     await updateFILES(body.data, body.uuid, false);

//     // 5) Отправляем ответ
//     return res.status(200).json({
//       status: "success",
//       message: "results export SUCCESSFUL!",
//     });
//   } catch (err) {
//     console.error(err);
//     return res.status(500).json({ status: "error", message: err.message });
//   }
// }

// async function updateFILES(resData, fileUuid, isFinished) {
//   // 2. Считываем текущий индекс файлов
//   const filesRaw = await redis.get("FILES");

//   let filesList = Array.isArray(filesRaw) ? filesRaw : [];

//   // 3. Готовим метаинформацию
//   const meta = {
//     eventName: resData.eventName || "Без названия",
//     lastUpdate: resData.lastUpdate,
//     isFinished,
//     eventStart: getEventStartTime(resData.results),
//   };

//   // 4. Удаляем старую запись этого uuid (если она есть)
//   filesList = filesList.filter((entry) => entry.uuid !== fileUuid);

//   // 5. Добавляем новую
//   filesList.push({ uuid: fileUuid, meta });

//   // 6. Перезаписываем индекс файлов
//   await redis.set("FILES", filesList);
// }

// function getEventStartTime(data) {
//   if (!data.heats) return null;
//   console.log("data.heats", data.heats);

//   // Получаем список ключей heats и сортируем их как числа
//   const heatKeys = Object.keys(data.heats).sort((a, b) => Number(a) - Number(b));
//   if (heatKeys.length === 0) return null;
//   console.log("heatKeys", heatKeys);

//   const firstHeat = data.heats[heatKeys[0]];
//   if (!firstHeat.rounds || firstHeat.rounds.length === 0) return null;
//   console.log("firstHeat.rounds", firstHeat.rounds);

//   const firstRound = firstHeat.rounds[0];
//   const formatedTime = firstRound.start_time_formatted || null;
//   console.log("formatedTime", formatedTime);

//   return formatedTime || null;
// }
