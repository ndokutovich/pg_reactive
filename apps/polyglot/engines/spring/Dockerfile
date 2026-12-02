FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml ./
RUN mvn -B -q dependency:go-offline
COPY src ./src
RUN mvn -B -q -DskipTests package

FROM eclipse-temurin:21.0.13.1_2-jre
WORKDIR /app
COPY --from=build /src/target/engine.jar ./engine.jar
USER nobody
ENTRYPOINT ["java", "-jar", "/app/engine.jar"]
