package dev.mikki.stream.api;

import dev.mikki.stream.shared.Problem;
import org.springframework.http.*;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.*;

@RestControllerAdvice
public class ApiErrors {
  /**
   * Атрибут запроса с кодом отказа: его читает {@code BlockGuard} после ответа — чтобы посчитать
   * отказ в метрах и, если он про адрес, в автоблоке. Код здесь, а не в разборе тела ответа: тело к
   * тому времени уже ушло.
   */
  public static final String CODE = "cord.problem.code";

  /**
   * Атрибут запроса «отказал предел по адресу» ({@link Problem#addressScoped}): только такие отказы
   * {@code BlockGuard} передаёт автоблоку. Нет атрибута — отказал предел участника, пропуска или
   * профиля, либо это не предел вовсе.
   */
  public static final String ADDRESS_LIMIT = "cord.problem.address-limit";

  @ExceptionHandler(Problem.class)
  public ResponseEntity<ProblemDetail> problem(Problem error) {
    var attributes =
        org.springframework.web.context.request.RequestContextHolder.getRequestAttributes();
    if (attributes != null) {
      attributes.setAttribute(
          CODE,
          error.code(),
          org.springframework.web.context.request.RequestAttributes.SCOPE_REQUEST);
      if (error.addressScoped())
        attributes.setAttribute(
            ADDRESS_LIMIT,
            Boolean.TRUE,
            org.springframework.web.context.request.RequestAttributes.SCOPE_REQUEST);
    }
    var body =
        ProblemDetail.forStatusAndDetail(
            HttpStatusCode.valueOf(error.status()), error.getMessage());
    body.setProperty("code", error.code());
    error.properties().forEach(body::setProperty);
    var response = ResponseEntity.status(error.status()).cacheControl(CacheControl.noStore());
    // Отказ «повторите позже» несёт срок и заголовком: его читают скрипты и прокси, а не только
    // браузер по полю {@code retryAfter} рядом с кодом ({@code MAINTENANCE}).
    if (error.properties().get("retryAfter") instanceof Number seconds)
      response.header(HttpHeaders.RETRY_AFTER, Long.toString(seconds.longValue()));
    return response.body(body);
  }

  /**
   * Замок не дался за {@code lock_timeout} ({@code DatabaseGuards}): сервер занят, а не сломан —
   * «попробуйте ещё раз» с коротким сроком, как у дренажа.
   */
  @ExceptionHandler(org.springframework.dao.PessimisticLockingFailureException.class)
  public ResponseEntity<ProblemDetail> busy(Exception ignored) {
    return problem(
        new Problem(
            503,
            "SERVER_BUSY",
            "Сервер занят — попробуйте ещё раз",
            java.util.Map.of("retryAfter", 2)));
  }

  // Тело multipart, которое не разобрать (нет границы), — ошибка клиента, а не 500: ядро multipart
  // не
  // принимает вовсе (05.12.2026, задача 7).
  @ExceptionHandler({
    MethodArgumentNotValidException.class,
    IllegalArgumentException.class,
    org.springframework.web.multipart.MultipartException.class
  })
  public ResponseEntity<ProblemDetail> invalid(Exception ignored) {
    return problem(new Problem(400, "INVALID_REQUEST", "Проверьте введённое и попробуйте ещё раз"));
  }

  @ExceptionHandler(org.springframework.http.converter.HttpMessageNotReadableException.class)
  public ResponseEntity<ProblemDetail> unreadable(Exception ignored) {
    return problem(new Problem(400, "INVALID_REQUEST", "Проверьте введённое и попробуйте ещё раз"));
  }
}
